# Publishing apps: the user's side

Status: **withdrawn 2026-12-08** with [ADR-0011](../adr/0011-publishing-apps.md), by the owner,
before any of it was built; sharing between Lem users ([`sharing.md`](sharing.md), ADR-0010,
ADR-0013) and own tabs (ADR-0014) cover the product's needs. Nothing in this file is planned: the
Share dialog has no General access section, and no screen shows publications. It is kept as the
record of the design and is not edited to match. `lemhosted.app`, which it names throughout as the
publication domain, never held a publication; since 2026-12-09 it is the hosted frames domain, for
your own and shared apps and own tabs, in place of `lemhost.app`, which is retired and kept
registered.

Original status: accepted with ADR-0011 on 2026-12-04; nothing here is
built. The ADR decides the architecture, the limits and the safety controls; this file draws what
the publisher and the visitor see. Its companion for sharing between Lem users is
[`sharing.md`](sharing.md); the two draw **one** Share dialog. Styling is the dashboard's own
(`components/ui`, Tailwind); dialogs follow `docs/design/dashboard-workspace.md` §1 (native
`<dialog>`, no injected styles).

Words (ADR-0010's terms): **your own apps** (only you), **shared apps** (named Lem users, signed
in, inside `app.lem.gg`), **published apps** or **publications** (people without a Lem account:
anyone with the link, specific people who sign in with Google or GitHub, or the public).
Publications live on `lemhosted.app`. The frames of your own and shared apps live on
`lemhost.app`, which no screen ever shows.

## 1. Principles

- **One Share dialog per app.** People (ADR-0010) at the top, "General access" (publishing) below,
  as people already know it from document sharing.
- **Say what happens, in plain words, before it happens.** Who can open it, until when, what they
  can do with the app, what they can see of the machine, what it costs the user's allowance.
- **Safe defaults.** Anyone with the link, 7 days, warning page on. The riskier choices (public,
  longer expiry) are one click away but never preselected.
- **Limits shown where they bite,** with the number used and the number allowed, never a silent
  failure.
- **No upsell copy** until paid plans exist. A limit says what it is and how to free room.

## 2. The Share dialog

Opened from an app's row (Apps page, machine page) and from the Workspace tab's menu. A terminal's
Share dialog has the people section only ([`sharing.md`](sharing.md) §3.1). On an app, people
appear once app frames are on `lemhost.app` (ADR-0010 §7.4), and General access once publishing
ships; until then each section shows why it is missing. Publish is disabled, with the reason, when
the machine's engine is too old ("Update Lem Engine on this machine to publish apps:
`lem update`").

### 2.1 Not published (the default state)

```
┌─ Share "notes" on laptop ────────────────────────────────────── × ┐
│ notes · port 3000                                                 │
│                                                                   │
│ People                                                            │
│  ┌────────────────────────────┐ ┌───────────┐ ┌──────────┐        │
│  │ bob@example.com            │ │ Can use ▾ │ │ 7 days ▾ │[Invite]│
│  └────────────────────────────┘ └───────────┘ └──────────┘        │
│  ● Alice (you)                          Owner                     │
│  ● Carol  carol@example.org · Google    Can use   6 days left  ⋯  │
│                                                                   │
│ General access                                                    │
│  [lock] Restricted                                     [Publish]  │
│     Only you and the people above, signed in to Lem, can open it. │
│                                                          [Done]   │
└───────────────────────────────────────────────────────────────────┘
```

The People section is ADR-0010's, row for row as [`sharing.md`](sharing.md) §3.1 draws it
(invitations, "waiting for you", Renew, Disconnect, Stop sharing).

### 2.2 Publishing

```
┌─ Publish "notes" ────────────────────────────────────────────── × ┐
│ Who can open it                                                   │
│  (•) Anyone with the link                                         │
│      The link has a secret part. Without it, the address          │
│      shows "You need the full link".                              │
│  ( ) Specific people                                              │
│      They sign in with Google or GitHub. No Lem account           │
│      needed.   [ ana@example.com, ...            ] 0 of 10        │
│  ( ) Anyone (public)                                              │
│      Anyone who finds the address can open it.                    │
│                                                                   │
│ Address                                                           │
│  https://k3v9q2xr7m4tz8pw5hcn.lemhosted.app   (random, for links) │
│                                                                   │
│ Link expires   [ in 7 days ▾ ]   (1 day, 7 days, 30 days)         │
│                                                                   │
│ ▸ More options                                                    │
│    [ ] Hide this machine's address from visitors                  │
│        Visitors connect through Lem's relay. Slower, and it       │
│        uses your visitor relay allowance on every byte.           │
│                                                                   │
│ Visitors who connect directly see this machine's public           │
│ internet address, as with any website.                            │
│                                                                   │
│ ⚠ Anyone who can open this app can use it as you would. If it     │
│   has no login of its own (a notebook, an editor, an admin        │
│   page), they can control this machine through it.                │
│                                                                   │
│ Publications 1 of 3 · Visitor relay 0.4 of 5 GB this month        │
│                                                                   │
│                                        [Cancel]   [Publish]       │
└───────────────────────────────────────────────────────────────────┘
```

- **The address follows the audience** (ADR-0011 §6.1). Anyone with the link: a random name of 20
  characters, not editable, so the link never shows the app's name. Specific people or public: a
  name the owner chooses, defaulting to the app's name; if it is taken, Lem adds a short suffix:

  ```
   https://[ notes-4fk2 ].lemhosted.app      ✓ available   ("notes" is taken)
  ```

  Switching between link and the other two changes the address, and the dialog says so. Names
  are one label: never `notes.alice.lemhosted.app`, never anything from an email address.
- **Publish** runs a re-authentication first when the last sign-in is older than ADR-0007's window
  (a top-level round trip to the provider, as approving a machine does). Every later change
  (extend, new link, people, address option, a domain) does the same.
- The warning line is always shown; it is not a checkbox to tick.
- **Specific people** shows the list editor; addresses are checked for form only. "No Lem account
  needed" is literal: visitors are not added to the user's account. To give a Lem user the app in
  their own dashboard, add them under People instead.
- **Public** adds one line under the choice: "Visitors see a Lem warning page first." (as link).
- When the owner's setting for this app is **Direct only**, "Hide this machine's address" is
  disabled with "This app is set to Direct only, so visitors cannot use Lem's relay."

### 2.3 Published

```
┌─ Share "notes" on laptop ────────────────────────────────────── × ┐
│ People                                                            │
│  ● Alice (you)                          Owner                     │
│  ● Carol  carol@example.org · Google    Can use   6 days left  ⋯  │
│                                                                   │
│ General access                                                    │
│  [link] Anyone with the link · expires 11 Dec        [Change ▾]   │
│                                                                   │
│  https://k3v9q2xr7m4tz8pw5hcn.lemhosted.app/#lem=Qm9…  [Copy link]│
│                                                                   │
│  Visitors now: 2 · direct 2, relayed 0                            │
│  Visitor relay this month: 0.4 of 5 GB · resets 1 January         │
│                                                                   │
│  [Extend 7 days]  [New link]  [Unpublish]                         │
│                                                                   │
│  Your own domain  (phase 2)        [Add domain]                   │
│  API and webhook access  (phase 3)  Off                           │
└───────────────────────────────────────────────────────────────────┘
```

- **New link** rotates the token: "Everyone using the old link loses access within seconds."
- **Unpublish** asks once: "Visitors lose access within seconds." For a chosen name it adds "The
  address is kept for you for 30 days." Then General access shows "Restricted".
- **Taken down** (by Lem): the section shows "Lem took this publication down on 4 Dec: reported as
  phishing. [Read the notice] [Appeal]" and no controls but Unpublish. The notice is in the
  dashboard; Lem sends no email.
- An expired publication shows "Expired 11 Dec. [Publish again for 7 days]".

## 3. Lists and usage

- **Apps page and machine page:** a small globe or link icon beside a published app, with a tooltip
  ("Anyone with the link · expires 11 Dec").
- **Sharing page** (Settings & security → Sharing, [`sharing.md`](sharing.md) §3.8): one page for
  everything the user gives others. Its **Published** section lists every publication across
  machines, with address, audience, expiry, visitors now, the machine and whether it is online. A
  machine that is offline shows "Visitors see 'This app is offline'". There is no separate
  Publications page.
- **Usage panel** (Settings → Usage), one table for every limit, from `GET /v1/entitlements`
  (ADR-0011 §10.1):

```
Usage · Free plan
  Active shares             2 of 25
  Pending invitations       1 of 20
  Active publications       1 of 3
  Custom domains            0 of 1
  Your relay this month     3.2 of 7 GB    resets 1 January
  Visitor relay this month  0.4 of 5 GB    resets 1 January
  People per publication    up to 10
  Longest publication       30 days
```

Every limit message has the same shape: "You have 3 of 3 active publications. Unpublish one to
publish this app." No "upgrade" button while there is nothing to buy.

## 4. Your own domain (phase 2)

```
┌─ Add a domain to "notes" ─────────────────────────────────────── × ┐
│ Domain   [ notes.example.com              ]                        │
│                                                                    │
│ Add these two records at your DNS provider:                        │
│  Type   Name                          Value                        │
│  TXT    _lem-verify.notes.example.com lem-verify=7f3c…      [Copy] │
│  CNAME  notes.example.com             custom.lemhosted.app  [Copy] │
│                                                                    │
│ Status   ◌ Waiting for DNS (checked every minute, up to 48 h)      │
│          ✓ TXT found  ◌ CNAME found  ◌ Certificate                 │
│                                                                    │
│ Only subdomains (notes.example.com), not example.com itself.       │
│                                             [Close]  [Check now]   │
└────────────────────────────────────────────────────────────────────┘
```

- Adding the domain asks the owner to confirm it's them (re-authentication), as every change does.
- When all three are ticked: "notes.example.com is live. The lemhosted.app address keeps working."
- Removing the domain says: "Remove the CNAME at your DNS provider too. Until you do, the name
  points at Lem and shows 'No app here'." The TXT token is bound to this account, so no one else can
  attach the name while the CNAME dangles (ADR-0011 §7.4).

## 5. What a visitor sees

### 5.1 The warning page (link and public, free plan; first visit per browser, 7 days)

```
┌───────────────────────────────────────────────────────────────┐
│  lem                                                          │
│                                                               │
│  You're about to open an app that runs on someone's own       │
│  computer.                                                    │
│                                                               │
│  notes.lemhosted.app                                          │
│                                                               │
│  It was published with Lem. Lem has not reviewed it. Don't    │
│  enter passwords, payment details or personal information     │
│  unless you know and trust who sent you this link.            │
│                                                               │
│               [ Continue to the app ]                         │
│                                                               │
│  Report abuse · What is Lem?                                  │
└───────────────────────────────────────────────────────────────┘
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
| "Specific people", not signed in | "notes.lemhosted.app is shared with specific people. [Sign in with Google] [Sign in with GitHub]" (the sign-in runs on app.lem.gg) |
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

`https://<name>.lemhosted.app/__lem/report` and a link on every warning page: a reason (phishing,
malware, copyright, child safety, other), an optional description and an optional email for
follow-up. A child-safety report goes to the top of the queue and its text is not shown back to the
reporter. Thanks page: "Thank you. Every report is read by a person." Reports join the same queue
as reports from Lem users ([`sharing.md`](sharing.md) §3.4, ADR-0010 §9).
