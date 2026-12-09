# Admin dashboard

Status: proposed with [ADR-0012](../adr/0012-admin-dashboard.md), 2026-12-04. Built on branch
`feat/admin-dashboard`. Logo, colours, type, spacing, icons and components are the dashboard's
(`web/dashboard/src/index.css`, `components/ui`, `lib/icons.tsx`); this page gives structure, copy
and behaviour.

The admin dashboard is a read-only view of what the control plane holds, for the person who runs
it. It changes nothing: every change stays a `lem-control admin` command on the host
(`docs/operations/deploy.md`), which is audited already. It is reached only through an SSH tunnel
to the host (ADR-0012 §2); there is no public address, no sign-in and no roles.

## 1. Who uses it, and for what

One operator (the owner today; a self-hoster on their own control plane), at a laptop, with an SSH
key to the control-plane host. Each job is a question; each page answers one.

| Job | The question | Where |
|---|---|---|
| Health | Is the service working? Is anything failing closed? | Overview (attention list), System |
| Growth and onboarding | Who signed up? Is anyone stuck: an enrollment that never finished, or with an allowlist, an allowed address never used or a refused sign-up? | Overview, Sign-ups, Enrollments, Users |
| Relay and cost | Who is relaying, how much this month, will it pass the budget? Is the meter reporting? | Relay, Overview |
| Abuse and attack | Floods, locked codes, cloned keys, failed machine sign-ins, refused sign-ups | Overview (attention), Audit |
| The fleet | What engine versions are out there, how many are behind? | Machines, System |
| Support and incident | What happened to this user or this machine, and when? | User, Machine, Audit |

What it never does: change anything, show what a terminal or app shows (the control plane cannot
see it and must not start), act or view as a user ("impersonation"), or show a secret.

## 2. Information architecture

```
Lem admin  ─┬─ Overview        /admin/                 what needs attention first; the numbers
            ├─ Users           /admin/users            ─► User      /admin/users/:id
            ├─ Machines        /admin/machines         ─► Machine   /admin/machines/:id
            ├─ Enrollments     /admin/enrollments
            ├─ Sign-ups        /admin/signups
            ├─ Reports         /admin/reports
            ├─ Relay           /admin/relay
            ├─ Audit log       /admin/audit
            └─ System          /admin/system
```

Eleven routes, nine in the navigation. Everything an id names links to its page (a user id to the
User page, a machine id to the Machine page, an enrollment id to Enrollments filtered to it). Every
page title is `<Page> · Lem admin`; a detail page's is `User u_01J… · Lem admin`: an id, never an
email or a name. No email or name is ever in a URL.

### Shell

The dashboard's shell, smaller: a left **sidebar** (md and up) with the Lem logo and the word
"Admin" beside it, then the eight links (`aria-label="Admin"`), and at its foot the control plane's
public origin and version ("app.lem.gg · v0.1.4") and one line: "Read-only. Changes are
`lem-control admin` commands on the host." Below md: a top bar with the logo and a horizontally
scrolling nav strip, as the dashboard does. No Create, no Search dialog, no sign-out (there is no
session): closing the SSH tunnel ends access.

**The access token.** Before any page, the operator pastes the access token lem-control wrote at
its start (ADR-0012 §2.3). The prompt is a centred card: "Paste the access token", one line on why
("lem-control makes a new one each time it starts; it keeps other programs on this computer out"),
the command to copy (`ssh ubuntu@<control-plane host> cat /var/lib/lem/admin/admin.token`, with
the hint that the SSH login must be in `lem-admin`), a password field and `Open`. A wrong token
stays on the card with "That token was not accepted…"; a token refused later (lem-control
restarted) brings the card back with "The access token has expired…", and `Open` returns to the
same page. The token lives in the tab's `sessionStorage` only; `Forget token` in the banner clears
it. The tab title is `Access token · Lem admin`.

A thin banner across the top of every page, muted, never dismissible:
`Admin · <public origin> · read-only`. It tells the operator which control plane the tunnel reaches
(a self-hoster may have two).

### Visual language

The dashboard's tokens and components: `Card`, `Badge`, `Alert`, `Button` (`outline`, `ghost`,
`sm`), `Input`, `Select`, `Skeleton`, `Separator`, `Kbd`. Icons are Phosphor through the
dashboard's rules (bold to 18 px, regular at 20-24 px, decorative, `aria-hidden`). The dashboard has
one (light) theme today, and so does this; when the dashboard gains a dark theme, the admin entry
takes the same tokens. Monospace (`font-mono`) for ids, versions, counts in tables and byte figures.
Numbers right-aligned with tabular figures (`tabular-nums`).

## 3. Pages

### 3.1 Overview `/admin/`

```
┌ Admin · https://app.lem.gg · read-only ─────────────────────────────────────────────────────────┐
│ Overview                                                   Window [ 24 hours ▾ ]   ⟳ Refresh      │
│ Updated 14:02:10 UTC                                                                              │
│                                                                                                   │
│ Needs attention                                                                                   │
│ ┌───────────────────────────────────────────────────────────────────────────────────────────────┐ │
│ │ ⚠ Relay refused to everyone: no relay meter report for 60 s                       Relay →     │ │
│ │ ⚠ 2 users used over 80% of their relay allowance this month                       Relay →     │ │
│ │ ⓘ 3 sign-ups refused in the last 24 hours: someone may be waiting to be allowed   Sign-ups →  │ │
│ │ ⓘ 4 machines run an engine older than v0.1.4                                      Machines →  │ │
│ └───────────────────────────────────────────────────────────────────────────────────────────────┘ │
│                                                                                                   │
│ ┌ Users ──────────┐ ┌ Machines ───────┐ ┌ Live now ───────┐ ┌ Relay, December ─────────────────┐ │
│ │ 42              │ │ 61 online / 88  │ │ 17 connections  │ │ 182 GB  · projected 410 GB        │ │
│ │ 3 new · 24 h    │ │ 2 added · 24 h  │ │ 3 relay-only    │ │ of a 900 GB budget  ▓▓▓▓░░░░░░    │ │
│ │ 1 disabled      │ │ 4 behind        │ │ 9 browsers      │ │ meter reporting · 4 s ago         │ │
│ └─────────────────┘ └─────────────────┘ └─────────────────┘ └───────────────────────────────────┘ │
│                                                                                                   │
│ ┌ New users per day, last 30 days ──────────┐ ┌ Sign-ins per day, last 30 days ─────────────────┐ │
│ │      ▂    ▅                    ▇           │ │ ▃▅▆▄▅▇▆▅▄▅▆▇▆▅▄▅▆▇▆▅▄▅▆▇▆▅▄▅▆█                    │ │
│ │ ▁▂▁▃▁▂▄▁▂▁▃▁▁▂▁▃▁▂▁▁▃▁▂▁▄▁▂▁▃█               │ │                                                  │ │
│ │ 5 Nov                          4 Dec        │ │ 5 Nov                                  4 Dec    │ │
│ │                             [ Show table ]  │ │                                  [ Show table ] │ │
│ └────────────────────────────────────────────┘ └─────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Needs attention** first: one row per condition, worst first (critical, then warning, then
  info), each with its icon and level as text (never colour alone) and a link to the page that
  explains it. The conditions and their levels are fixed in the API (§6.1). Empty: a success
  `Alert`, "Nothing needs attention." The window (24 hours, 7 days, 30 days; default 24 hours)
  applies to the counted events, never to the totals.
- **Tiles**: a big number, two or three lines below it. The relay tile's bar is the month to date
  against the budget when one is configured (`admin.relay_budget`, ADR-0012 §4); without one, the
  month to date and the projection only. Without a relay allowance the tile says "No relay
  allowance configured" and nothing else.
- **Charts**: two single-series bar charts (§5). No auto-refresh: `Refresh` re-reads, and the time
  of the last read is shown.

### 3.2 Users `/admin/users`

```
│ Users                                                                    42 users · ⟳ Refresh    │
│ [ Search by user id ]  [ Search by email ]   Status [ All ▾ ]                                   │
│ ┌──────────────┬────────────────────┬──────────┬───────────┬────────────┬──────────┬───┬────────┐ │
│ │ User         │ Email              │ Provider │ Status    │ Created ▾  │ Last seen│ M │ Relay  │ │
│ ├──────────────┼────────────────────┼──────────┼───────────┼────────────┼──────────┼───┼────────┤ │
│ │ u_01JE…Q3 ⧉  │ user@example.org   │ google   │ ● Active  │ 2 d ago    │ 3 min ago│ 3 │ 1.2 GB │ │
│ │ u_01JD…7K ⧉  │ other@example.org  │ github   │ ○ Disabled│ 12 d ago   │ 11 d ago │ 0 │    0 B │ │
│ └──────────────┴────────────────────┴──────────┴───────────┴────────────┴──────────┴───┴────────┘ │
│ 1-50 of 42                                                         [ ‹ Previous ] [ Next › ]    │
```

- The Users list shows emails, by the operator's decision of 2026-12-06: each row is the user's id
  and, beside it, their email ("–" when the provider sent none); never the name. Every other list
  and page shows a user's email beside their id too, and a machine's name beside its id (the
  operator's decision of 2026-12-06). `⧉` copies the full id (§4.3). Activating a row opens
  the User page.
- **Search by user id**: a prefix of the id (in the URL). **Search by email**: a part of an
  address (at most 320 bytes, no space, control or bidirectional character), case-insensitive,
  held in the page and never put in the address bar; it narrows the list. It is how a support request ("I am user@…, I'm stuck") becomes a user id. A search by
  email is audited as its own view (§7), without the address.
- Sort by Created (default, newest first), Last seen, Relay (this month) or Email. Filter by
  status.

### 3.3 User `/admin/users/:id`

```
│ ‹ Users                                                                                          │
│ u_01JE5Q…Q3 ⧉                                                   ● Active                         │
│ ┌ Account ─────────────────────────────────────────────────────────────────────────────────────┐ │
│ │ Email           alice@example.com  (verified by Google)                                      │ │
│ │ Name            Alice Example                                                                │ │
│ │ Provider        google · https://accounts.google.com · subject 1098…  ⧉                     │ │
│ │ Created         2 Dec 2026, 09:14 UTC (2 d ago)                                              │ │
│ │ Tenant          t_01JE…  ⧉                                                                   │ │
│ │ Allowlist       al_01JE… (email entry, bound 2 Dec 2026)                                      │ │
│ │ To disallow     lem-control admin disallow google https://accounts.google.com 1098…  ⧉       │ │
│ └──────────────────────────────────────────────────────────────────────────────────────────────┘ │
│ ┌ Machines (3) ─────┐ ┌ Sign-in sessions (live 2 of 5) ─────┐ ┌ Relay ──────────────────────────┐ │
│ │ m_…  online v0.1.4│ │ Chrome on macOS · 203.0.113.0/24    │ │ December 1.2 GB of 7 GB  ▓░░░░  │ │
│ │ m_…  offline …    │ │ signed in 2 d ago · seen 3 min ago   │ │ 12 months  [ bars ]             │ │
│ └───────────────────┘ └──────────────────────────────────────┘ └─────────────────────────────────┘ │
│ ┌ Recent events (50) ──────────────────────────────────────────────── View in audit log → ─────┐ │
│ │ 14:01 UTC  machine.enrolled  m_…  203.0.113.7                                                │ │
│ └──────────────────────────────────────────────────────────────────────────────────────────────┘ │
```

The Allowlist row shows the entries that admit the account; with sign-up open it shows only when
one exists, and the command line reads "To disable this account" (`disallow` disables it in either
mode).

Below Account, **Limits**: the user's plan and every limit `lem-control admin entitle` knows
(ADR-0011 §10.3), each with its value; one the operator set is marked "Set by the operator" with
its note and when, and the `entitle` command is shown for copying. Relay counts against the user's
own allowance (the override, else the plan's).

The one page that shows a name: this is the detail row the operator needs to answer a support
request. Each view is audited. The command lines are shown for copying, never run. The
workspace shows as "Workspace saved 3 min ago (revision 41)": a last-active signal, never its tabs.

### 3.4 Machines `/admin/machines`

A version strip above the table: "Engine versions in the field", one bar per version (active
machines), the latest release marked "latest"; activating a bar filters the table to it. The
table: machine id, name (the alias its owner gave it), owner (user id and email), status
(`Active`, `Removed`), online (a dot and the word), engine version (with a `Behind` outline badge),
enrolled, last seen. Filters: status, online, version; search by machine id prefix (in the URL),
owner user id (in the URL), or a part of the name or of the owner's email (at most 320 bytes;
spaces allowed, as names have them; no control, bidirectional or other invisible character),
case-insensitive, held in the page and never put in the address bar (audited as its own view,
without the text, §7). Sort by Enrolled (default), Last seen, Engine, Name or Owner (by email).
A name may predate today's label rules, so every page shows a machine's name, now or at an event,
with each character the display-text rule refuses as U+FFFD, as a report's text is shown (§3.7a).

### 3.5 Machine `/admin/machines/:id`

Identity (name, id, owner with their email, tenant, status, online, engine version, key version, policy epoch, key
fingerprint, enrolled, removed, last seen), Keys (every key the machine held: version, fingerprint,
state, added), Enrollment (the one it came from, while kept), Resources (counts only: "3 terminals:
2 running, 1 exited · 1 app: running · updated 4 min ago"; never names, ports or anything else from
the inventory), Live (connections open now, how many asked for relay only), Recent events (50), and
the line "To remove it: `lem-control admin revoke-machine m_…` (a restore step; the owner's Remove
in the dashboard acts at once)".

### 3.6 Enrollments `/admin/enrollments`

Every enrollment the control plane still keeps (pending ones, and others for 24 hours after they
expire, longer when a machine came from one: ADR-0002 §6): id, status (`Pending`, `Approved`,
`Confirmed`, `Denied`, and `Expired` when a pending or approved one passed its expiry), OS and engine
version the machine said, the network it started from (/24 or /48, never the address), started,
expires, last poll, approver (user id and email), the machine it became or replaces (id and
name). Filter by status. A
pending one older than its poll interval × 3 shows "Not polling". The hostname hint is not shown.

### 3.7 Sign-ups `/admin/signups`

Mode first, then the providers configured, then what the mode makes useful. The hosted service runs
sign-up open (a public alpha); a self-hoster may run an allowlist. Nothing on the page calls either
"invite-only".

**Sign-up open** ("Sign-up is open: anyone a configured provider signs in becomes a user"):

- **Recent sign-ups** (the newest 50 users, entry or not): id and email, provider, status, created.
- **Disabled users** (the newest 500): the same columns. With sign-up open, `disallow` (which
  disables an account) is what keeps someone out.
- **Refused sign-ups**, only when the control plane still keeps some: "Refused while sign-up was
  allowlist." Sign-up open refuses no one.
- **Allowlist entries**, only when some exist, last: the allowlist mode's table below, with "They
  limit nothing while sign-up is open." and "Not signed in yet" as a plain outline badge, not a
  warning (nobody is waiting on it).

**Allowlist** ("Sign-up is allowlist: only allowed accounts can sign up"), three sections:

- **Allowlist** (`n` entries): entry id, provider, kind (`Email`, `Account`), bound (to a user id,
  linked, with that user's email) or "Not signed in yet" (an allowed address never used: the
  "stuck" signal), added. An email entry's own address is hidden; `Show email` reveals it in that
  row (one audited read per entry, §7): the person it allows is not a user yet, so their address
  is never in a list. A bound row offers it too: the address the entry was made for may differ from
  the user's email now (a provider's address for a user can change after binding), and the row
  shows the user's. The command to remove an entry is shown for copying.
- **Refused sign-ups** (the newest 50 of the 1,000 the control plane keeps): time and network.
  Counts for 24 hours and 7 days. The text says where the identity to `allow` is: "The provider
  and subject of each refusal are in lem-control's log (`docker compose logs control`), never in
  the database."
- **Users no entry admits** (signed up while sign-up was open, or disallowed): id and email.

### 3.7a Reports `/admin/reports`

Abuse reports (ADR-0010 §9, ADR-0011 §12.3), newest first: id, received, reason, reporter (a user,
linked, with their email, or "anonymous visitor"), subject (a user, linked, with their email,
and/or a grant id). A report's own words
are hidden; `Show text` reveals them in that row (one audited read per report, §7), as given but
with every character the wire's display-text rule refuses (controls, bidirectional controls, line
and paragraph separators, zero-width and other invisible characters, tags) shown as U+FFFD, so
that a reporter's text cannot disguise itself on the page. The page says how to act: `lem-control admin disallow` the
user, or `entitle <user> publications=0` to suspend publishing. *Amended 2026-12-08:* publishing
is withdrawn with ADR-0011; the `publications` key still exists in `entitle` but limits nothing, so
the page's second suggestion (built, `Reports.tsx`) suspends nothing. An "anonymous visitor"
reporter came with ADR-0011's report form, which is not planned; the column still shows one if a
row has no reporter.

### 3.8 Relay `/admin/relay`

Month selector (the months that have usage, newest first). Meter: state (`Reporting`, `Failing
closed`, `Alert`, `Off`), why, and the last report ("4 s ago"); its report streams (one per coturn
process: boot id prefix, last sequence, last seen). Month to date, projection to the end of the
month (linear: month to date ÷ elapsed fraction; labelled "projected" and absent in a month's first
day), and the budget when configured, with the month split into users' own machines and what is
shared with them (ADR-0015 §8.4). A 12-month bar chart of totals. The table: a row per user and
relay pool (own machines, shared with them) by bytes this month (id and email), with the pool's
allowance (the plan's, or the operator's override, marked "custom";
"unlimited" has no share) and their share of it (a small bar and the percentage), `Over` /
`Near` badges at 100% / 80%. Live: connections now and how many asked for relay only (the control
plane cannot tell whether an `auto` connection fell back to the relay; it says so).

Cost: the page states bytes, never money. Lightsail bills only transfer beyond the instance's
allowance, and the TURN host's byte stop holds coturn under it (ADR-0006 §3.6), so the budget line
is the figure that matters: "projected 410 GB of the 900 GB budget". The budget is configuration
(`admin.relay_budget`, the TURN host's `LEM_BYTE_STOP_GB`), since the control plane cannot read the
other host's settings.

### 3.9 Audit log `/admin/audit`

```
│ Audit log                                                                                        │
│ Group [ All but admin views ▾ ]  Type [ Any ▾ ]  User [ u_…    ]  Machine [ m_…   ]              │
│ From [ 2026-12-03 00:00 ] To [ 2026-12-04 23:59 ] (UTC)                          [ Clear ]       │
│ ┌──────┬──────────────────────┬─────────────────────────┬───────────┬─────────┬────────────────┐ │
│ │ #    │ Time (UTC)           │ Event                   │ User      │ Machine │ Detail         │ │
│ │ 9182 │ 4 Dec 14:01:07       │ machine.enrolled        │ u_…       │ m_…     │ 203.0.113.0/24 │ │
│ └──────┴──────────────────────┴─────────────────────────┴───────────┴─────────┴────────────────┘ │
│                                                              [ Newer ]  [ Older › ]              │
```

Newest first, 50 a page, by event id. Groups: Sign-in (`session.*`), Accounts and sign-up
(`user.*`, `allowlist.*`, `signup.refused`), Enrollment (`enrollment.*`), Machines (`machine.*`),
Security (floods, locked codes, refused confirms, clone or rollback, duplicate sessions, failed
machine sign-ins, permits rejected, signing keys, client errors), Admin views (`admin.viewed`).
"All but admin views" is the default, so reading the log does not fill the page with its own
reads. The user is shown with their email and the machine with its name now. An address is shown
as its network (/24 or /48), here and on every page; the machine's names at the event (as added,
renamed from and to) are on the User and Machine pages' event lists. Filters are in the URL (ids,
types, times: never an email).

### 3.10 System `/admin/system`

Version and commit of lem-control, the latest engine release it knows, started, uptime. The
configuration that is not secret (origins, sign-up mode, session lifetimes, providers, TURN URLs,
TTL, allowance, the relay budget) and the list of what is redacted (§8). Permit-signing keys (kid,
state, created, withdrawn). The database: schema version and migrations applied, file size,
row counts per table. Live: engines connected, browsers, connections, operations in flight.

## 4. Behaviour common to every page

### 4.1 Loading, empty, error

- **Loading**: the page's frame renders at once with `Skeleton` rows in place of tables and tiles
  (never a spinner over a blank page). A refresh keeps the old data visible and dims it.
- **Empty**: a sentence that says what would be here and why it is empty: "No machines yet. A
  machine appears here once its owner adds it from the dashboard." / "No events match these
  filters." with `Clear filters`.
- **Error**: a destructive `Alert` in the page with what failed and what to try: "Could not read
  users: the control plane answered 503 (timeout)." and `Try again`. A refused request (the front
  door's 403: wrong Host, cross-site) says "This page must be opened at http://127.0.0.1:<port>/admin/
  through the SSH tunnel" (ADR-0012 §2.3). The tunnel down (fetch fails): "Cannot reach the control
  plane. Is the SSH tunnel still open?".
- **Not found** (an id that does not exist, or no such admin page): the dashboard's not-found page
  (lem.gg's 404 look): "User not found" or "Machine not found", or "Page not found", and one button
  back. The id comes from the address, so it is named ("No user u_… on this control plane.") only
  when it has the control plane's id shape (`u_` or `m_` and a ULID); anything else is not shown.

### 4.2 Times

Every time is stored in UTC and shown two ways: relative ("3 min ago", "in 6 d") in lists, and the
absolute UTC time in its `title` and on detail pages ("2 Dec 2026, 09:14:03 UTC"). Never the
browser's time zone: the operator compares with logs, which are UTC. Relative times are computed
from the response's `now_ms`, not the browser's clock.

### 4.3 Tables

- One table component. Column headers that sort are buttons with `aria-sort`; one sort at a time.
- Filters sit in one row above the table and are mirrored in the URL's query string (never an
  email), so a view can be reloaded and pasted into an incident note.
- Pagination: 50 rows a page, `Previous` / `Next`, and "1-50 of 312" when the total is known. The
  audit log pages by event id ("Older", "Newer") and shows no total.
- Ids: the start and end in monospace (`u_01JE…Q3`), the full id in `title`; `⧉` copies the whole
  id and says "Copied" for 2 s (`aria-live`).
- Laptop width (1280 px and down to 1024 px): tables keep every column and scroll horizontally in
  their card; the sidebar stays. Below md (768 px) the shell switches to the top bar; tables scroll.
  Phones are not a target but nothing overlaps or is cut off.

## 5. Charts

One approach, everywhere: a small SVG bar chart drawn by one component (`AdminBars`), no chart
library and nothing fetched. Single series only, so one colour (the dashboard's near-black
`foreground` at 80%, the latest bar in `brand` orange as the one highlight), no legend (the title
names the series). Bars have 4 px rounded tops anchored to a baseline and a 2 px gap; axis text in
`muted-foreground`, first and last labels only, a recessive baseline, no grid. Every bar is a hover
and focus target taller than the bar (the full column), with a tooltip "3 Dec · 4 new users".
Every chart has `role="img"`, an `aria-label` that states the total and the peak, and a
`Show table` toggle with the same numbers. Values are never conveyed by colour alone. Charts used:
new users per day, sign-ins per day (Overview), relay bytes per month (Relay, User), engine
versions (Machines; a horizontal version of the same marks).

## 6. Data: what the API returns

`GET /admin/api/v1/...` only, with the header `Lem-Admin: <access token>` (ADR-0012 §2.3); without
it, or with an old or wrong one, 401 `{"error": "token"}`, and nothing is read or audited. JSON; times are Unix
milliseconds UTC (`*_ms`), sizes are bytes. Every response carries `now_ms`. Lists take `limit`
(1-100, default 50) and `offset` (0-10,000), or for the audit log `before` (an event id); they
return `total` where it is cheap and exact. Errors: `{"error": "<code>"}` with 400 `bad_request`,
404 `not_found`, 503 `timeout`, 500 `internal`.

| Endpoint | Returns |
|---|---|
| `service` | `service` (origin, version, commit, started, sign-up mode): the shell's banner on every page; no account data, not audited |
| `overview?window=24h\|7d\|30d` | `attention[]` (`level`, `code`, `count`, `link`), `users`, `machines`, `live`, `relay`, `enrollments`, `signups`, `daily[]` (30 days of `new_users`, `sign_ins`, `machines_enrolled`), `service` |
| `users?q=&email=&status=&sort=created\|last_seen\|relay\|email&order=&offset=&limit=` (`email`: a part of an address, at most 320 bytes) | `items[]` (`id`, `email`, `provider`, `status`, `plan`, `created_ms`, `last_seen_ms`, `machines`, `sessions_live`, `relay_month_bytes`), `total` |
| `users/{id}` | `user` (with `email`, `display_name`, `issuer`, `subject`, `tenant_id`, `plan`), `signup` (the mode), `limits[]` (`key`, `doc`, `value`, `overridden`, `set_ms`, `note`), `entitle_command`, `allow_entries[]`, `sessions[]` (20 newest), `machines[]`, `relay` (`allowance_bytes`, `shared_allowance_bytes`, 12 months of `bytes` and `shared_bytes`), `workspace`, `events[]` (50) |
| `machines?q=&owner=&search=&status=&online=&version=&sort=enrolled\|last_seen\|version\|name\|owner&order=&offset=&limit=` (`search`: a part of the name or of the owner's email, at most 320 bytes, spaces allowed) | `items[]` (`id`, `name`, `owner_user_id`, `owner_email`, `status`, `online`, `engine_version`, `behind`, `key_version`, `enrolled_ms`, `last_seen_ms`, `revoked_ms`), `total`, `versions[]` (active machines per engine version), `latest_engine_version` |
| `machines/{id}` | `machine` (with `name`, `owner_email`, `fingerprint`), `keys[]`, `enrollment`, `inventory` (counts only), `live`, `events[]` (50) |
| `enrollments?status=&id=&offset=&limit=` | `items[]` (with `approver_email`, `machine_name`, `replaces_machine_name`; no hostname, no address, no code), `total`, `retention_s` |
| `signups` | `mode`, `providers[]`, `entries[]` (with the bound user's `user_email`; never the entry's own email), `refused` (`recent[]` 50, `in_24h`, `in_7d`, `kept_max`), `without_entry[]`, `recent_users[]` (50 newest), `disabled_users[]` (500 newest), each with `user_email` |
| `signups/entries/{id}/email` | `email` (one entry; audited) |
| `reports?offset=&limit=` | `items[]` (`id`, `created_ms`, `reason`, `reporter_user_id`, `reporter_email`, `subject_user_id`, `subject_email`, `subject_grant_id`, `text_bytes`; no text), `total`, `reasons[]` |
| `reports/{id}/text` | `text` (one report's words, made printable; audited) |
| `relay?month=YYYY-MM` | `enabled`, `allowance_bytes`, `shared_allowance_bytes`, `budget_bytes`, `month`, `months[]`, `month_bytes` (both pools), `month_shared_bytes`, `projected_bytes`, `totals[]` (12 months), `users[]` (top 100 rows, one per user and `pool`, `own` or `shared`, each with its `user_email`, the pool's `allowance_bytes`, -1 unlimited, and `overridden`), `meter`, `live` |
| `audit?group=&type=&user=&machine=&enrollment=&since_ms=&until_ms=&before=&limit=` | `items[]` (with `actor_email`, `machine_name`; address as network; no `alias`, `previous_alias`), `next_before`, `types[]`, `groups[]` |
| `system` | `version`, `commit`, `started_ms`, `latest_engine_version`, `config` (not secret), `redacted[]`, `database`, `signing_keys[]`, `live` |

### 6.1 Attention conditions

| Code | Level | When |
|---|---|---|
| `relay_fail_closed` | critical | the relay ledger refuses relay to everyone now (meter silent 60 s, or unmapped usage) |
| `relay_alert` | warning | relay-only credentials minted but the meter saw no allocation |
| `relay_over_budget` | warning | the month's projection passes `admin.relay_budget` |
| `users_over_allowance` / `users_near_allowance` | warning / info | users at 100% / 80% of their own allowance this month |
| `reports_received` | warning | abuse reports received in the window |
| `signing_key_withdrawn` | warning | a permit-signing key was withdrawn in the window |
| `security_events` | warning | floods, locked codes, refused confirms, clone or rollback, duplicate sessions, permits rejected in the window (count) |
| `machine_auth_failed` | warning, info under 10 | failed machine sign-ins in the window |
| `sign_in_failed` | info | failed sign-ins in the window |
| `signups_refused` | info | sign-up allowlist only: refused sign-ups in the window ("someone may be waiting to be allowed") |
| `invited_not_signed_in` | info | sign-up allowlist only: email entries never bound, older than 7 days ("allowed email addresses have not signed in after 7 days"; the code's name predates the wording) |
| `enrollments_stuck` | info | pending enrollments not polling, or denied in the window |
| `machines_behind` | info | active machines on an engine older than the latest release |

Event counts come from the newest 100,000 audit events at most (the query's bound, ADR-0012 §5);
past that the overview says "counted over the newest 100,000 events".

## 7. Audit of the operator's views

Every API read that returns account data records one `admin.viewed` event. Its reason is the view
(`overview`, `users`, `user`, `user_search`, `machines`, `machine_search`, `machine`, `enrollments`, `signups`,
`signup_email`, `reports`, `report`, `relay`, `audit`, `system`), then the uid of the operator's SSH
login on the server, from the socket's peer credentials (`user.uid1000`), then for a revealed report
its id when the audit's reason grammar can carry it (`report.uid1000=01JE…`, an alphanumeric id).
The subject is in its usual column (the viewed user's tenant, the reported user's tenant for a
report's text, the machine, the enrollment, the allowlist entry). No address and no actor: the
operator is not a Lem user. The same view of the same subject by the same login (each report its
own subject) is recorded once per 10 minutes, so a refresh, a page of results or a re-sort does not add rows; the
audit log hides `admin.viewed` unless its group is chosen, so reading it does not feed itself.

## 8. Never shown

Session cookies and their hashes; device and user enrollment codes and their hashes; enrollment
challenges; continuity tokens and their hashes; the PKCE verifier, state and nonce of sign-ins in
progress (only their count); permits; the TURN secret, relay handles and the meter's key; OIDC
client secrets; the permit-signing private key (only its kid and public state); a machine's
inventory beyond counts (names, ports, states per resource); the workspace's tabs; the enrollment's
hostname hint and start address; any client address (only its /24 or /48); provider tokens
(never stored). A user's email only beside that user's id, and a machine's name only beside that
machine's id (the operator's decisions of 2026-12-06: every list and page that shows one), and an
allowlist entry's own address only in its revealed row; names only on the User page; a report's
words only when that report's are revealed.

## 9. Not built, on purpose

- Any action: allow, disallow, revoke, raise epochs. Those are `lem-control admin` commands
  (`docs/operations/deploy.md`), audited, run on the host. The pages show the command to copy, each
  argument single-quoted; when an argument (an OIDC subject or issuer is the provider's text) has a
  character outside `[A-Za-z0-9._:@/+=-]`, the page shows no command and says why.
- Impersonation, "view as", any view of terminal or app content.
- Its own sign-in, roles, an allowlist of operators: the SSH key is the login (ADR-0012 §2).
- `admin.lem.gg`: the pages and the API are built so that a later move changes the front door
  only (ADR-0012 §7). Not built now.
- Auto-refresh and live streams: every page reads on load and on `Refresh`.
- Changing a plan or a limit, or acting on a report: `lem-control admin entitle` and `disallow`,
  shown for copying.
