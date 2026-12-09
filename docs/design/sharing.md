# Sharing between Lem users: flows and screens

Status: accepted with [ADR-0010](../adr/0010-sharing-between-users.md) on 2026-12-04. The control
plane's API is built, behind `sharing.enabled` ([`sharing-api.md`](sharing-api.md)); the screens
are not. The ADR holds the rules and their reasons; this file holds the flows and the key
screens, as ASCII wireframes. Its companion for publishing is [`publishing.md`](publishing.md):
the two draw **one** Share dialog (people here; "General access" on apps there) and one Sharing
page. *Amended 2026-12-08:* publishing is withdrawn with ADR-0011 and `publishing.md` is kept only
as history; the Share dialog is people only, on terminals and apps alike, and the parts of this file
about published apps, General access and publications (marked where they stand) are not planned. Components are the dashboard's own (`components/ui`, Tailwind, native
`<dialog>`, CSP `style-src 'self'`; see `dashboard-workspace.md` §1). Copy follows Lem's style:
short, plain, no hedging.

Every name, email, machine alias and terminal label on these screens comes from an identity
provider or another user. The control plane sanitises them, but the dashboard **escapes every
one**: rendered as text only, never as HTML, Markdown or part of a URL or style.

## 1. Vocabulary in the interface

| Concept | Label | Never |
|---|---|---|
| Giving someone access | **Share** | "Invite to workspace", "Add member" |
| Roles | **Can view**, **Can type** (terminals); **Can use** (apps); **Can use this machine** (phase 3) | "Viewer/Editor/Admin", "Read/Write" |
| Removing it (owner) | **Stop sharing** | "Delete user" |
| Removing it (grantee) | **Leave** | "Unsubscribe" |
| Cutting one live connection | **Disconnect** | "Kick" |
| What others shared with you | **Shared with me** | "Guest access" |
| An unaccepted share | **Invitation** | "Request" |
| Apps only you can open | **Your own apps** | "Private apps" |
| Apps named Lem users can open | **Shared apps** | "Team apps" |
| ~~Apps people without a Lem account can open~~ | ~~**Published apps**, **publications** ([`publishing.md`](publishing.md))~~ | ~~"Public apps" for link or people audiences~~ |
| ~~The section of the Share dialog for people without a Lem account~~ | ~~**General access**~~ | ~~"Visibility"~~ |

*(The two struck rows are withdrawn 2026-12-08 with ADR-0011.)*

No screen shows `lemhosted.app`, where the frames of your own and shared apps and their own tabs
live (since 2026-12-09; `lemhost.app` before, now retired). *(Withdrawn 2026-12-08: published apps
were to show a `lemhosted.app` address; there are no published apps in this sense.)*

## 2. Flow: share a terminal (owner)

```
Workspace tab ⋯ / Terminals row ⋯ ──► Share…
   │
   ▼
[Share dialog]  email or "Create a link" · role · expiry
   │                │
   │                └─ Can type ──► warning step ──► re-authenticate (if > 10 min)
   ▼
[Invitation created]  copy link  ·  "Bob also sees it in Lem if he signs in with this address"
   │
   ▼  (Bob accepts)
[Notice: Bob accepted]  ──► Give access ──► re-authenticate ──► engine confirms ──► Active
                          └► Decline
```

## 3. Screens

### 3.1 Share dialog (owner)

```
┌─ Share "build" on laptop ─────────────────────────────────────────┐
│                                                                    │
│  Add people                                                        │
│  ┌──────────────────────────────────┐ ┌────────────┐ ┌──────────┐  │
│  │ bob@example.com                  │ │ Can view ▾ │ │ 7 days ▾ │  │
│  └──────────────────────────────────┘ └────────────┘ └──────────┘  │
│  or  [ Create a link instead ]                                     │
│                                                       [ Invite ]   │
│                                                                    │
│  Who has access                                                    │
│  ● Alice (you)                         Owner                       │
│  ● Carol  carol@example.org · Google   Can view   6 days left  ⋯   │
│    connected now                                                   │
│  ○ dave@example.net                    Invitation  5 days left  ⋯  │
│  ◐ Erin  erin@example.com · GitHub     Accepted · waiting for you  │
│                                         [ Give access ] [ Decline ]│
│                                                                    │
│  ⓘ Shared terminals show everyone who is connected.                │
│                                                         [ Done ]   │
└────────────────────────────────────────────────────────────────────┘
⋯ on a row: Renew · Disconnect (if connected) · Stop sharing
```

- This is a terminal's dialog: people only, with "Terminals can be shared only with people who use
  Lem." under the list. An app's dialog has the same People section (role **Can use**) and
  **General access** below it ([`publishing.md`](publishing.md) §2). *(General access withdrawn
  2026-12-08 with ADR-0011: an app's dialog is people only.)*
- The role menu lists **Can view** first and selected by default.
- Expiry options: 1 hour, 8 hours, 24 hours, 7 days, 30 days (90 days for view and apps). No
  "never". Defaults: Can view 7 days, Can type 24 hours.
- The dialog never says whether an address has a Lem account.

### 3.2 "Can type" warning (owner, before the invitation is created)

```
┌─ Let bob@example.com type in "build"? ────────────────────────────┐
│                                                                    │
│  ⚠ Bob will be able to run any command as you on laptop,           │
│    read and change your files there, and open your other           │
│    terminals on it.                                                │
│                                                                    │
│    Share this only with someone you would hand your unlocked       │
│    computer to. Never share it because someone contacted you       │
│    offering help or support.                                       │
│                                                                    │
│    Access ends in  [ 24 hours ▾ ].  You can stop it at any time.   │
│                                                                    │
│                       [ Cancel ]  [ Continue and confirm it's you ]│
└────────────────────────────────────────────────────────────────────┘
```

"Continue and confirm it's you" runs ADR-0007's re-authentication when the last sign-in is older
than 10 minutes, and returns here.

### 3.3 Invitation created (owner)

```
┌─ Invitation ready ────────────────────────────────────────────────┐
│  Send this link to Bob. It works once and expires on 11 Dec.       │
│  ┌─────────────────────────────────────────────────┐ [ Copy ]      │
│  │ https://app.lem.gg/i/7Q2K…                      │               │
│  └─────────────────────────────────────────────────┘               │
│  If Bob signs in to Lem with bob@example.com, he also finds it     │
│  under Shared with me. Nothing is shared until you confirm him.    │
│                                                         [ Done ]   │
└────────────────────────────────────────────────────────────────────┘
```

### 3.4 Accept page (grantee, `/i/<token>` or from Shared with me)

```
┌─ Alice wants to share a terminal with you ────────────────────────┐
│                                                                    │
│   From     Alice Martin                                            │
│            alice@example.com · verified by Google                  │
│   What     terminal "build" on Alice's machine "laptop"            │
│   Access   Can view: you see it live; you cannot type              │
│   Until    11 Dec 2026, 14:00                                      │
│                                                                    │
│   Alice will see your name, email and when you are connected.      │
│   A direct connection shows your network address to her machine.   │
│                                                                    │
│   [ Accept ]   [ Decline ]   [ Decline and block Alice ]           │
│                                              Report this invitation│
└────────────────────────────────────────────────────────────────────┘
```

- Every field is the CP's record, shown as text with control and bidi characters stripped
  (ADR-0002 N-07). There is no message from the sender.
- A mismatched address: "This invitation is for another email address. Sign in with that
  account, or ask Alice to share with this one." A signed-out visitor is sent to sign in first,
  then back here (`return_to`).
- After Accept: "Waiting for Alice to confirm it's you." The invitation moves to **Shared with
  me → Waiting**.

### 3.5 Owner's confirm notice

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ ◐ Bob Smith (bob@example.com · Google · on Lem since 2025) accepted your     │
│   invitation to "build" on laptop (Can view).   [ Give access ]  [ Decline ]  │
└──────────────────────────────────────────────────────────────────────────────┘
```

Shown on the owner's Home, in the Share dialog, and on the Sharing page. If laptop is offline:
"Give access" is disabled with "laptop is offline. Access can be given when it is back."

An invitation by email given on its acceptance (ADR-0010 §18) has no confirm. The owner is told
on Home instead, and in the nav's count, until they dismiss it or stop sharing; the control plane
keeps the notice, so it survives reloads and is there on the next visit:

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ ◐ Bob Smith joined "build" on laptop (Can view).   [ Stop sharing ] [ Dismiss ]│
└──────────────────────────────────────────────────────────────────────────────┘
```

### 3.6 Shared with me (grantee, route `/shared`)

```
Shared with me
───────────────────────────────────────────────────────────────────────────
Invitations (1)
  Terminal "deploy" · Dave's "server-2"    Can type · until 5 Dec
  dave@example.net · Google                [ Review ]

Waiting for the owner (1)
  App "grafana" · Carol's "nas"            Can use · accepted 2 h ago

Shared with you (2)
  ▣ "build"    Alice's laptop    Can view   ● online   6 days left   [ Open ] ⋯
  ▣ "notebook" Erin's desktop    Can use    ○ offline  20 days left  [ Open ] ⋯
                                                       ⋯ : Leave · Block Erin · Report
───────────────────────────────────────────────────────────────────────────
```

Shared resources never appear in the grantee's own Machines, Terminals or Apps lists, so nobody
mistakes someone else's machine for their own.

### 3.7 A shared terminal in the Workspace (both sides)

Owner's tab:

```
┌ build · laptop ─────────────────────────────── Shared ● Bob (can type)  Carol (viewing) ⋯ ┐
│ alice@laptop:~/src$ make                                                                    │
│ …                                                                                           │
```

`⋯` on a person: Disconnect · Stop sharing with Bob. The "Shared" pill opens the Share dialog.

Grantee's tab:

```
┌ build · Alice's laptop ─────────────── Shared by Alice · viewing · Bob (can type) is here ┐
│ alice@laptop:~/src$ make                                                                    │
```

- The people list updates as the engine reports attaches (`attached_by`, ADR-0010 §6.2).
- Inside the terminal, the engine shows a one-line tmux message when someone joins or leaves:
  `Bob joined (can type)` (for a person at the machine itself).
- A viewer's tab shows "viewing: typing is off" and the keyboard row (mobile) is hidden.
- When access ends, the tab is replaced by: "Alice stopped sharing *build*." or "Your access to
  *build* expired." with **Close tab**.
- *Built 2026-12-05 (a "Can view" tab, ADR-0010 §16 item 19):* beside **View only**, the owner's
  window size in cells (`· 132×50`, from the frame's `view_size`, the space kept before the first so
  nothing moves). When the view's stream ends (`stream_end`), a card over the pane:
  - refused: "This terminal can't be viewed yet." / "Its machine needs a newer Lem Engine.",
    **Try again**;
  - ended: "The view ended.", then why when the dashboard knows it from its own state (Shared with
    me: `"Alice" stopped sharing.`, the name quoted and cut at 48 characters, "Access expired.",
    "You left."; a revoke on the connection: "Your access to this terminal ended.").
  - A share that is over, or revoked, outranks refused: **Try again** only while the share can
    still be used.

  `view_size` sends nothing. `stream_end` ends the attempt locally: one `close` to the frame, the
  connection's signaling subscription dropped; nothing goes to the engine or the control plane, and
  nothing reconnects by itself. The size's tooltip names no one. The tab keeps the
  "Shared with you" mark and Full screen; it has no `+`, More, Paste (the frame's, hidden in
  view mode) or program-copy question.
- *Built 2026-12-06:* where there is little room (a phone, a viewport under 500 px high, iOS's
  keyboard up) the guest's line is one line: the mark, "by" and the owner's name, View only or Can
  type, and the size; no provider, email or people (the tab chip counts them). The name is a
  button: who shared it in full (name, provider, email, what the guest may do). Short of room the
  size goes first, then the name is cut; the mark and the badge never are: below that the line
  wraps. A guest's full screen keeps that line above the frame, then a count of who else is
  connected and Exit, which nothing on the line can push out; the mark and the owner's name are
  never drawn over the terminal's output.

### 3.8 Sharing page (owner, Settings & security → Sharing)

```
Sharing
─────────────────────────────────────────────────────────────────────────────────────
Shared by you
  Resource           With                     Access     Ends      Last connected
  build · laptop     Bob Smith (Google)       Can type   in 20 h   now            ⋯
  build · laptop     Carol (Google)           Can view   in 6 d    yesterday      ⋯
  grafana · nas      dave@example.net         Invitation in 5 d    —              ⋯
                                         ⋯ : Renew · Disconnect · Stop sharing · History

Published
  App · machine      Address                              Who      Ends     Visitors now
  notes · laptop     k3v9q2xr7m4tz8pw5hcn.lemhosted.app   Link     in 6 d   2         ⋯
  docs · nas         docs.lemhosted.app                   Public   in 29 d  0         ⋯
                                         ⋯ : Extend · New link · Unpublish · History

Blocked people
  mallory@example.com (Google)                                       [ Unblock ]
─────────────────────────────────────────────────────────────────────────────────────
History (90 days): invited · accepted · access given · connected · disconnected · ended
```

*(The Published section is withdrawn 2026-12-08 with ADR-0011; the page lists shares and blocked
people only.)*

### 3.9 Notices

- Owner, on every session for 14 days (ADR-0007 §3.4 pattern): "build on laptop shared with Bob
  (can type) on 4 Dec from 203.0.113.0/24. Not you? [Review] [Dismiss]".
- ~~Owner, on every session for 14 days, for a publication: "notes on laptop published on 4 Dec
  from 203.0.113.0/24. Not you? [Review] [Dismiss]".~~ (Withdrawn 2026-12-08 with ADR-0011.)
- Owner, once per grant: "Bob connected to build for the first time."
- Grantee: "Alice shared build with you", "Alice gave you access", "Your access to build ended".
- Sign out everywhere (owner):

```
┌─ Sign out everywhere ─────────────────────────────────────────────┐
│  Every session except this one will be signed out.                 │
│                                                                    │
│  Also stop these, given in the last 14 days:                       │
│   [x] build · laptop → Bob Smith   given from another session      │
│   [ ] grafana · nas → Dave         given from this session         │
│   [x] notes · laptop → published   from another session            │
│                                                                    │
│                               [ Cancel ]  [ Sign out everywhere ]  │
└────────────────────────────────────────────────────────────────────┘
```

*(The "notes · laptop → published" row is withdrawn 2026-12-08 with ADR-0011.)*

## 4. Empty and error states

| Where | Text |
|---|---|
| Share on a machine whose engine is too old | "laptop runs Lem Engine 0.1.4. Sharing needs 0.1.N or later. Update it with `lem update`." |
| Share an app before app frames are on a domain of their own (phase 1b; `lemhosted.app` on the hosted service) | The app's Share dialog has no People section; it says "Sharing apps with people who use Lem is coming." |
| Limit reached | "You have 20 open invitations. Cancel one, or wait for one to be accepted." |
| Link reused or expired | "This invitation has already been used or has expired. Ask Alice for a new one." |
| Grantee re-authentication for Can type | "Confirm it's you to type in Alice's terminal." → re-authentication → back |
| Shared with me, nothing | "Nothing is shared with you yet. When someone shares a terminal or app with you, it appears here." |
