# Publishing apps: the user's side

Status: proposed with ADR-0011; nothing here is built. The ADR decides the architecture, the
limits and the safety controls; this file draws what the publisher and the visitor see. Placeholder
domain: `lem.page` stands for the publication domain the owner has yet to choose (ADR-0011 Q1).
Styling is the dashboard's own (`components/ui`, Tailwind); dialogs follow
`docs/design/dashboard-workspace.md` §1 (native `<dialog>`, no injected styles).

## 1. Principles

- **One Share dialog per app.** People (ADR-0010) at the top, "General access" (publishing) below,
  as people already know it from document sharing.
- **Say what happens, in plain words, before it happens.** Who can open it, until when, what they
  can do with the app, what they can see of the machine, what it costs the user's allowance.
- **Safe defaults.** Anyone with the link, 7 days, warning page on. The riskier choices (public,
  hide address off, longer expiry) are one click away but never preselected.
- **Limits shown where they bite,** with the number used and the number allowed, never a silent
  failure.
- **No upsell copy** until paid plans exist. A limit says what it is and how to free room.

## 2. The Share dialog

Opened from an app's row (Apps page, machine page) and from the Workspace tab's menu. Publish is
disabled, with the reason, when the engine does not report `app.publish` ("Update Lem Engine on
this machine to publish apps: `lem update`").

### 2.1 Not published (the default state)

```
┌─ Share "notes" ──────────────────────────────────────────── × ┐
│ notes · port 3000 · on laptop                                  │
│                                                                │
│ People with access                                             │
│  (ADR-0010: invite Lem users)                                  │
│                                                                │
│ General access                                                 │
│  [lock] Only you                                     [Publish]│
│     Only you, signed in to Lem, can open this app.             │
└────────────────────────────────────────────────────────────────┘
```

### 2.2 Publishing

```
┌─ Publish "notes" ────────────────────────────────────────── × ┐
│ Address                                                        │
│  https://[ brisk-otter-4821 ].lem.page        ✓ available      │
│                                                                │
│ Who can open it                                                │
│  (•) Anyone with the link                                      │
│      The link has a secret part. Without it, the address       │
│      shows "You need the full link".                           │
│  ( ) Specific people                                           │
│      They sign in with Google or GitHub. No Lem account        │
│      needed.   [ ana@example.com, ...            ] 0 of 10     │
│  ( ) Anyone (public)                                           │
│      Anyone who finds the address can open it.                 │
│                                                                │
│ Link expires   [ in 7 days ▾ ]   (1 day, 7 days, 30 days)      │
│                                                                │
│ ▸ More options                                                 │
│    [ ] Hide this machine's address from visitors               │
│        Visitors connect through Lem's relay. Slower, and it    │
│        uses your visitor relay allowance on every byte.        │
│                                                                │
│ ⚠ Anyone who can open this app can use it as you would. If it  │
│   has no login of its own (a notebook, an editor, an admin     │
│   page), they can control this machine through it.             │
│                                                                │
│ Publications 1 of 3 · Visitor relay 0.4 of 5 GB this month     │
│                                                                │
│                                     [Cancel]   [Publish]       │
└────────────────────────────────────────────────────────────────┘
```

- **Publish** runs a re-authentication first when the last sign-in is older than ADR-0007's window
  (a top-level round trip to the provider, as approving a machine does).
- The warning line is always shown; it is not a checkbox to tick. For apps the user already marked
  as their own login-protected service, it stays.
- **Specific people** shows the list editor; addresses are checked for form only. "No Lem account
  needed" is literal: visitors are not added to the user's account.
- **Public** adds one line under the choice: "Visitors see a Lem warning page first." (as link).

### 2.3 Published

```
┌─ Share "notes" ──────────────────────────────────────────── × ┐
│ General access                                                 │
│  [link] Anyone with the link · expires 11 Dec        [Change ▾]│
│                                                                │
│  https://brisk-otter-4821.lem.page/#lem=Qm9…      [Copy link]  │
│                                                                │
│  Visitors now: 2 · direct 2, relayed 0                         │
│  Visitor relay this month: 0.4 of 5 GB · resets 1 January      │
│                                                                │
│  [Extend 7 days]  [New link]  [Unpublish]                      │
│                                                                │
│  Your own domain  (phase 2)        [Add domain]                │
│  API and webhook access  (phase 3)  Off                        │
└────────────────────────────────────────────────────────────────┘
```

- **New link** rotates the token: "Everyone using the old link loses access within a few minutes."
- **Unpublish** asks once: "Visitors lose access within a few minutes. The address is kept for you
  for 30 days." Then the app's row shows nothing published.
- **Taken down** (by Lem): the section shows "Lem took this publication down on 4 Dec: reported as
  phishing. [Read the notice] [Appeal]" and no controls but Unpublish.
- An expired publication shows "Expired 11 Dec. [Publish again for 7 days]".

## 3. Lists and usage

- **Apps page and machine page:** a small globe or link icon beside a published app, with a tooltip
  ("Anyone with the link · expires 11 Dec").
- **Publications page** (`/publications`, in Settings' neighbourhood): every publication across
  machines, with address, audience, expiry, visitors now, the machine and whether it is online. A
  machine that is offline shows "Visitors see 'This app is offline'".
- **Usage panel** (Settings → Usage), one table for every limit, from `GET /v1/entitlements`:

```
Usage · Free plan
  Active publications       1 of 3
  Custom domains            0 of 1
  Your relay this month     3.2 of 7 GB    resets 1 January
  Visitor relay this month  0.4 of 5 GB    resets 1 January
  People per publication    up to 10
  Longest link              30 days
```

Every limit message has the same shape: "You have 3 of 3 active publications. Unpublish one to
publish this app." No "upgrade" button while there is nothing to buy.

## 4. Your own domain (phase 2)

```
┌─ Add a domain to "notes" ────────────────────────────────── × ┐
│ Domain   [ notes.example.com              ]                    │
│                                                                │
│ Add these two records at your DNS provider:                    │
│  Type   Name                          Value                    │
│  TXT    _lem-verify.notes.example.com lem-verify=7f3c…  [Copy] │
│  CNAME  notes.example.com             custom.lem.page   [Copy] │
│                                                                │
│ Status   ◌ Waiting for DNS (checked every minute, up to 48 h)  │
│          ✓ TXT found  ◌ CNAME found  ◌ Certificate             │
│                                                                │
│ Only subdomains (notes.example.com), not example.com itself.   │
│                                         [Close]  [Check now]   │
└────────────────────────────────────────────────────────────────┘
```

- When all three are ticked: "notes.example.com is live. The lem.page address keeps working."
- Removing the domain says: "Remove the CNAME at your DNS provider too. Until you do, the name
  points at Lem and shows 'No app here'." The TXT token is bound to this account, so no one else can
  attach the name while the CNAME dangles (ADR-0011 §7.4).

## 5. What a visitor sees

### 5.1 The warning page (link and public, free plan; first visit per browser, 7 days)

```
┌──────────────────────────────────────────────────────────────┐
│  lem                                                          │
│                                                               │
│  You're about to open an app that runs on someone's own       │
│  computer.                                                    │
│                                                               │
│  brisk-otter-4821.lem.page                                    │
│                                                               │
│  It was published with Lem. Lem has not reviewed it. Don't    │
│  enter passwords, payment details or personal information     │
│  unless you know and trust who sent you this link.            │
│                                                               │
│               [ Continue to the app ]                         │
│                                                               │
│  Report abuse · What is Lem?                                  │
└──────────────────────────────────────────────────────────────┘
```

No app title, no publisher name or email, no app-controlled text. Continue sets the consent cookie
and starts connecting.

### 5.2 Connecting

A thin bar at the top of an otherwise blank page: "Connecting to the app…". After 4 s: "Still
connecting. Some networks need a relay; this can take a few seconds." After 30 s, the failure page
with the reason when known.

### 5.3 Failure and status pages (served by the bootstrap, Lem-styled, short)

| Situation | Page says |
|---|---|
| Link without its secret part | "You need the full link. Ask the person who sent it for the whole address." |
| "Specific people", not signed in | "notes on brisk-otter-4821.lem.page is shared with specific people. [Sign in with Google] [Sign in with GitHub]" (the sign-in runs on app.lem.gg) |
| Signed in, not on the list | "You're signed in as x@example.com, which doesn't have access. [Use another account]" |
| Expired | "This link has expired. Ask the person who sent it for a new one." |
| Machine offline | "This app is offline. It runs on someone's computer, which isn't connected right now." |
| Busy (visitor limit) | "This app has too many visitors right now. Try again in a minute." |
| Taken down | "This app was taken down for breaking Lem's rules." (no detail) |
| No service workers (some private modes) | "This app can't open in this browser window. Try a normal (not private) window or another browser." |
| Non-browser client, API access off | Plain text or JSON: "This address serves a Lem app to web browsers only." (406) |

### 5.4 Inside the app

The app fills the window. A small Lem tab in a bottom corner (collapsed by default, never over the
app's own controls on phones) offers "Report abuse" and "About this page". The address bar follows
the app's own path.

## 6. Abuse report (anyone, no account)

`https://<name>.lem.page/__lem/report` and a link on every warning page: a reason (phishing, malware,
copyright, child safety, other), an optional description and an optional email for follow-up. A
child-safety report goes to the top of the queue and its text is not shown back to the reporter.
Thanks page: "Thank you. Every report is read by a person."
