# ADR-0013: Sharing apps between Lem users

- **Status:** Proposed 2026-12-06. **Design only; nothing here is built.** The owner's open
  questions are §17; the build order is §14.
- **Date:** 2026-12-06 · **Deciders:** project owner
- **Number:** ADR-0009 is the post-quantum draft (PR #169) and ADR-0012 the admin dashboard; 0013
  is the next free number.
- **Scope:** ADR-0010's phase 1b: user A gives user B, both signed in to Lem, **"Can use"** on one
  of A's apps, by email or link, as terminals are shared today. Publishing to people without a Lem
  account stays ADR-0011.
- **Why a new ADR and not sections of ADR-0010.** ADR-0010 fixed the shape for apps (one role
  "Can use", the action `app.open`, the same grant store, the wait for frames on `lemhost.app`)
  and assumed phase 1b needs **no engine release** (ADR-0010 §11, ADR-0011 §20 step 4). Reading
  the code shows that it does (§3): an app is a port, not a session, and seven things the terminal
  path never needed must be decided together. ADR-0010 already runs to 1,600 lines with its
  implementation notes. This ADR keeps every ADR-0010 decision it does not name in §18.
- **Depends on:** ADR-0010 (grants, invitations, §18 email acceptance, presence, revocation,
  limits); ADR-0011 §10.1 (the one limits table), §13 (the seam), §20 (build order); ADR-0003 §3
  (labels), §4 (frames, sandbox), §6 (worker and `Origin` rule), §7 (residuals), §8 (domains), §9.4
  (clearing an origin); ADR-0004 §4.2 (dial guard, listener pin, headers), §4.4 (discovery), §6.5
  (stream limits); ADR-0006 §3.6 (relay is the connecting user's).

Evidence marks: **[V path:line]** read in this tree at `e61a8f7`; **[A]** assumed, not verified;
each [A] that matters is a test in §13.

## 1. Context

**What an app is.** An app resource is `(machine, app_ID)` naming one loopback port, with the
listener's UID pinned at creation (ADR-0004 §3.3, §4.2). The engine forwards each HTTP request or
WebSocket from the browser's frame to `127.0.0.1:port` or `[::1]:port`, through a dial guard that
re-reads the socket tables at every dial. Lem sees nothing inside the app.

**What is built already.**

- The engine admits `app.open` under an `app.user` share, and `share.grant` accepts an `app_`
  target: `protocol.RoleAppUser` [V `internal/protocol/share.go:40-56`], `guestAdmitted`
  [V `internal/engine/resources/shares.go:107-120`], the permit grammar [V
  `internal/protocol/permit.go:296-326`]. Released in v0.1.7 and v0.1.8.
- The app's own origin for the `Origin` rule is computed from the lease's principal, so a guest's
  requests are checked against the guest's label [V `internal/engine/resources/streams.go:380`].
- No `X-Forwarded-For` reaches an app: the host passes no client address [V
  `internal/engine/host/facade.go:204`], so the filter removes it [V
  `internal/engine/resources/internal/loopback/upstream.go:352-382`].
- The control plane (CP) refuses every non-terminal share and guest connection [V
  `internal/cp/live/sharesapi.go:271`, `:942`], and the `shares` table allows only terminals [V
  `internal/cp/store/migrations.go:404-405`].
- Frames are still on `*.u.lem.gg`, same-site with the dashboard; `lemhost.app` is unused [V
  `docs/operations/lightsail.md:97`].

**The fact that shapes everything.** The app cannot tell a guest from the owner: every request
arrives from the machine itself, with the owner's port, from loopback. **Sharing an app hands the
guest whatever the app gives anyone who can reach it from that machine.** Many apps trust exactly
that: dev servers, notebooks started without a token, admin panels on `localhost`, Rails' web
console, Home Assistant's trusted networks. Lem can bound *where* a guest's requests go; it cannot
bound *what the app does* with them.

## 2. Decision (summary)

1. **One role, "Can use"** (`app.user`, action `app.open`). No view-only role for apps (§4).
2. **What is shared is the app resource**, by ID: one port on one machine, the listener's UID
   pinned as today, and, new, the **listening program** pinned for guests: if a different program
   takes the port, guests are paused until it comes back or the owner lets it continue (§5).
3. **The engine enforces**, as for terminals. The CP can revoke, never grant; a compromised CP is
   no more powerful than today (§6.4). New engine controls: per-user upstream connection pools,
   guest stream caps with an owner reserve, `Lem-*` stripped from every request, `CONNECT`,
   `TRACE` and `TRACK` refused, the program pin, presence for apps, and all of it only on a
   session at control **version 4** (§6).
4. **The guest's frame is the guest's own label** on `lemhost.app`, cross-site with the dashboard,
   as ADR-0003 §3 already provides. App sharing still waits for the frame move and its browser
   measurements (ADR-0010 §7.4), and stays off on any deployment whose frames are same-site with
   its dashboard (§7.1).
5. **The app learns nothing new about the guest**: no identity header, no address. Guests look
   exactly like the owner to the app, and the dialog says so (§7.2).
6. **Limits:** the existing share rows (8 guest connections per app, 2 per person), plus fixed
   engine caps that keep a reserve for the owner (§8). Relay is the guest's own allowance.
7. **Presence:** the engine reports each connection that is using an app; owner and guests see who
   is connected, as on terminals. **Stop sharing** closes every open request, WebSocket and
   event stream within seconds (§9).
8. **Wire:** control version 4; no new operation (`share.grant` gains `repin`); migration **16**
   rebuilds `shares` to allow apps (§10).
9. **UI:** "Share…" on apps where it is on terminals, one dialog, honest copy that always shows
   (§11).
10. **Delivery:** frame move (no release) ∥ engine (release) ∥ control plane, then dashboard, then
    the end-to-end suite; four reviews (§14).

## 3. What the terminal-sharing code would get wrong if reused as is

| # | Finding | Consequence | Decision |
|---|---|---|---|
| F1 | Engines v0.1.7 and v0.1.8 (version 2) already accept `share.grant` on an app and admit app guests | A CP that sends an app grant to them shares the app with none of F2-F5's controls | CP sends app grants and mints app guest permits only on a session at version 4; a version-4 engine refuses both on any session below 4 (§10.1) |
| F2 | One HTTP connection pool per app, shared by every principal [V `internal/engine/resources/manager.go:601-613`] | An app that authenticates the **TCP connection** (NTLM, Negotiate, any app keyed on the connection) would serve a guest's request on a connection the owner authenticated | One pool per (app, user) (§6.2) |
| F3 | App stream limits are per app and per engine, with no reserve (ADR-0004 §6.5) | One guest can hold all 128 streams of the app and much of the engine's 512, refusing the owner his own app and his other apps | Guest caps inside the existing limits, with an owner reserve (§8) |
| F4 | The header filter strips `X-Lem-*` but not `Lem-*` [V `upstream.go:370-371`]; ADR-0011 §6.4 strips `Lem-Visitor-*` on visitor connections only | Once publishing adds `Lem-Visitor-Email`, an app that trusts it could be handed a forged one by a guest | Strip `Lem-*` from every app request, whoever sends it; ADR-0011 adds its headers after the strip (§6.3) |
| F5 | Presence (`attached_by`) lists terminal attachments only [V `shares.go:221-246`] | The owner could not see who is using a shared app | `attached_by` covers app connections, mode `use` (§9.1) |
| F6 | The listener pin is the UID only [V `loopback/guard.go:106-120`] | The owner runs a different program on a shared port (his `python3 -m http.server 8000` in his home directory after a shared Django on 8000) and the guest gets it | The program pin (§5.2) |
| F7 | Frames are same-site with the dashboard on hosted and on every self-hosted minimum layout (ADR-0003 §8.3) | A shared app, another person's code, runs same-site with the guest's session (ADR-0010 §7.4) | The move gates hosted; a site check gates every deployment (§7.1) |

Nothing else in the terminal path needs changing for apps: grant store, `share.grant`,
`policy.revoke{grants}`, reconciliation, the expiry timer, `grt` checks at every SYN, invitations,
§18's email acceptance, block and report all apply unchanged.

## 4. Role: "Can use" only

- **No "Can view".** HTTP has no read-only mode Lem can enforce: a `GET` can change state, apps
  read with `POST` (GraphQL, search forms), and WebSockets carry both ways. A "safe methods only"
  role would look like a boundary and not be one. Per-path rules are a non-goal (§15).
- **Re-authentication** as ADR-0010 and §18 already require: an email invitation needs the owner's
  fresh step-up when it is made (it gives access on acceptance); a link invitation needs it at the
  confirm. No grantee step-up: unlike "Can type", the access is bounded by the app, not the account.
- **Expiry** as decided (ADR-0010 §8.2, §14 item 2): 7 days by default, at most 90; the engine
  enforces it [V `shares.go:50-54`].
- **The dialog's copy** (§11) is always shown, never behind a click, and says: the guest uses the
  app as the owner can from that machine; Lem passes the visits as the owner's and cannot limit what
  happens inside; an app with no sign-in of its own, or that trusts visits from its own machine,
  gives full use; some apps run commands or read files; every guest sees the same app; and never
  to share because someone offered help (ADR-0010 §7.1's Quick Assist line, as some apps are a
  shell).

## 5. What is shared

### 5.1 The resource

The grant names the app's ID (ADR-0010 §5.1), never a port number or a name.

| Event | Effect on the share |
|---|---|
| Renamed | Kept; the guest sees the new name |
| Deleted ("Delete app") | Grant deleted with the row (`state.PruneShares`); share `ended` (`resource_gone`) |
| Connected again on the same port | A new `app_` ID: no access |
| Listener UID changes | Every dial is refused `foreign_listener` for everyone, as today; nothing new |
| A different program of the same UID takes the port | Guests paused (§5.2); the owner unaffected |
| The app stops (nothing listens) | Requests fail `unavailable`, for everyone; the share stays |
| Engine restart | Grants and pins persist in `state.json` (schema 2) |
| Machine replaced or state lost | Grants gone; reconciliation ends the share (ADR-0010 §8.4) |

**The other-UID rule.** An app the owner approved for another UID (`docker-proxy`, `ollama`) or
pinned `none` (Docker DNAT) can be shared like any other. The dialog says whose listener it is
("served by the user *root* on nas, not by you"), because the owner's approval was for himself.

### 5.2 The program pin (guests only)

- **Identity.** A hash of the listening process's executable path and arguments, kept in the
  engine's state with the grant, never sent anywhere. Read only for a listener of the engine's own
  UID: Linux maps the LISTEN row's socket inode to a process through `/proc/<pid>/fd` and reads
  `exe` and `cmdline`; darwin uses the pcb's owning pid, as discovery does (ADR-0004 §4.4). Another
  user's or a `none`-pinned listener has no readable process: no program pin, the UID pin alone,
  and the dialog says "Lem can't see which program serves this port".
- **When it is taken.** At `share.grant`, from the current listener; if nothing listens then, at
  the first dial after it, whoever's.
- **When it is checked.** At every guest dial, but resolved only when the listening socket differs
  from the one last resolved (an inode cache), so the scan runs once per restart of the app, not
  per request. A resolve that fails or exceeds discovery's bounds is a mismatch: guests fail closed.
- **On a mismatch** the guest's request gets `502` with the fixed text `app changed`; the grant is
  reported `held: "listener_changed"` (§10.1); the owner's own requests are untouched. When the
  original program serves the port again, the hold clears by itself.
- **Continue sharing** is the owner's `share.grant` update with `repin: true` (re-authentication,
  as any `share.grant`): the engine pins what listens now. It widens access, so only the owner's
  operation can do it (ADR-0010 §6.2).
- **What it is not.** It is not a boundary against the owner's own processes, which can exec
  anything with any arguments. It catches the owner's mistake of running something else on a
  shared port. Arguments that change between restarts (a dev server started with other flags)
  pause guests until the owner continues. Open question Q1.

## 6. Enforcement

### 6.1 Admission (unchanged)

ADR-0010 §6.3 applies as built: the verifier and `admitGrant` both require the guest permit's `grt`
to name a live grant for that user, that app and `app.open`, unexpired in CP time, at every SYN.
Every HTTP request is its own stream, so every request is re-admitted [V
`streams.go:368-407`]; a revoked or expired grant refuses the next request and closes the lease.

### 6.2 New engine controls

1. **Pools per user.** The upstream transport is keyed by (app, principal subject); a guest's
   request never rides a connection opened for the owner or another guest (F2).
2. **Guest stream caps** (§8), checked before the dial, refused `busy` like ADR-0004 §6.5.
3. **Program pin** (§5.2).
4. **Presence** for app connections (§9.1).
5. **Version gate**: app guest permits and app `share.grant` only on a version-4 session (F1).

### 6.3 What a guest can send, and where it stops

A guest controls his own frame, so the engine assumes any SYN the permit allows.

| Attempt | Result | Control |
|---|---|---|
| Another port or host: absolute-form `http://h/`, `//h/x`, `CONNECT` authority | `invalid_argument` | Path must be `/…` and not `//` [V `internal/engine/host/streams.go:386-395`]; target and `Host` fixed to the literal upstream [V `upstream.go:209-221`] |
| `CONNECT`, `TRACE`, `TRACK` | **New:** refused `invalid_argument` for everyone. Browsers cannot send them (Fetch's forbidden methods), so nothing legitimate breaks; it stops a guest tunnelling through an app that is a forward proxy | `validMethod` |
| Follow a redirect elsewhere | Never followed by the engine (ADR-0004 §4.2); a cross-origin `Location` becomes a link in a new tab (ADR-0003 §6.4) | unchanged |
| DNS rebinding, `Host` games | No name is resolved; `Host` is the literal address | unchanged |
| Another loopback service, the LAN, the engine | The guard dials only `127.0.0.1`/`::1` at the app's port and pinned UID [V `guard.go`]. The engine has no TCP listener (its local API is a Unix socket, P5) | unchanged |
| A terminal, another app, `shell`/`tcp`/`file` streams, machine operations, `app.discover`, re-sharing | Uniform `not_found`: one resource per permit, SYN types `terminal`/`http`/`websocket` only [V `internal/engine/host/router.go:98-104`], operations owner-only | unchanged |
| WebSocket to another target | Same target and guard; only `Cookie`, `Origin`, `Sec-WebSocket-Protocol` forwarded; `Origin` rule applies [V `upstream.go:259-308`] | unchanged |
| Forge `Lem-Visitor-Email`, `X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `X-Lem-*` | Stripped; **new:** every `Lem-*` too | §3 F4 |
| CSRF via a foreign `Origin` | Refused for unsafe methods and upgrades; the guest's own label is rewritten as the owner's would be | ADR-0003 §6.2 |
| Request smuggling | `Content-Length` from the SYN ignored, hop-by-hop dropped, header values validated by `net/http` | unchanged |
| The app's own SSRF, proxying, code execution | **Allowed**: it is what the app does for any visitor. The copy says so | §4 |

### 6.4 What the control plane can and cannot do

Compared with terminals, nothing changes structurally; the boundary is the port instead of the
view layers.

| If this is compromised | Can | Cannot |
|---|---|---|
| CP code or permit key with the control channel | Everything the owner can, as today: mint owner permits to the app, or `share.grant` it to anyone. Serve the dashboard and runtime code that reads the app in either browser (ADR-0002 §12, ADR-0003 §7) | More than today: app sharing adds no power |
| CP database only | Write `shares` rows; deny service; and, as §18 item 6 records, mint a live owner session to ask for a grant | Grant access by a row: the engine has no such grant; resurrect a revoked one (reconciliation) |
| A CP bug in the new app paths | Mint a guest permit naming the wrong app, kind or user | Get it admitted: the engine checks the share's user, resource, kind, action and expiry |
| A passive or honest-but-curious CP | See who connects to which app, when, and the relay bytes | Read any request or response: DTLS end to end; the relay carries ciphertext |

## 7. Isolation

### 7.1 In the guest's browser

- **Origin.** `https://a<core>.lemhost.app`, `core` over (`cp_origin`, **guest's** user ID,
  machine ID, app ID) (ADR-0003 §3, unchanged). So it differs from the owner's label for the same
  app, from every resource of the guest's own, and from every other guest's. Its worker, cookie
  jar, Cache and IndexedDB are that origin's alone.
- **Cross-site with the dashboard.** On `lemhost.app` the dashboard's session cookie is never sent
  by the app, `Domain=lem.gg` flooding cannot evict it, and desktop Chromium and Firefox keep the
  app out of the dashboard's process (ADR-0003 §8.2). This is the gate of ADR-0010 §7.4, kept: the
  move first, after B-4, B-6 and B-8 in the cross-site profile; if they fail on a supported browser,
  app sharing waits for the owner's ruling.
- **Every deployment, not only hosted.** The CP turns app sharing on only when the registrable
  domain (public suffix list) of `cp_origin` differs from that of `LEM_ORIGIN_SUFFIX`. Otherwise
  share creation for an app is the uniform `not_found` and `me.response` has no `app_sharing`.
  Terminal sharing is unaffected. Open question Q3.
- **Same-site with the guest's own apps.** All labels share `lemhost.app`, which is not on the public
  suffix list. A shared app can set native `Domain=lemhost.app` cookies (label hosts strip
  `Cookie` and accept 1 MB headers, and app cookies live in each worker's jar, so this floods
  nothing that matters [A, test SA-11]), and it may share a process with the guest's own app frames
  (Spectre-class reads, ADR-0003 §7). Listing `lemhost.app` removes both; open question Q4.
- **Frames.** As for any app (ADR-0003 §4): no top-level navigation, `frame-src 'self'`, exact
  `frame-ancestors`, `clipboard-write`, `fullscreen`, modals, popups and downloads. A guest gets
  what any website he opens gets; nothing more is taken away, so apps work as they do for the owner.
- **Messages.** App script shares the connection frame's realm (ADR-0003 §7): it can drive its own
  connection and send that frame's messages to the dashboard, which accepts only the frame
  vocabulary and never requests a permit, changes a label or opens a URL because of one (ADR-0002
  N-30). Its worst is relaying the guest's own connection to the app, which it could proxy anyway.
- **What the app learns about the guest:** what any website learns of a visitor (his address from
  its own outside requests or WebRTC, the browser, what he types into it), and his label, a hash of
  IDs the owner already knows. Never the guest's Lem session, permits, dashboard or other origins.
- **What the guest keeps after access ends:** whatever he already received. When a share leaves
  Shared with me, the dashboard clears that one origin as sign-out does (ADR-0003 §9.4), once no tab
  frames it. Tidiness, not a control: the guest's browser is his.
- **Phishing inside the frame.** The owner's app can draw a fake sign-in. The dashboard's chrome
  marks the tab as someone else's app, and Lem never asks for credentials inside a frame (ADR-0003
  §7); the accept page says so.

### 7.2 On the owner's machine

- **Guests look exactly like the owner**: the TCP peer is loopback, `Host` is
  `127.0.0.1:<port>`, `Origin` is rewritten to the upstream's, no `X-Forwarded-For`, no identity.
  Apps that trust their own machine trust the guest. The dialog says so (§4, §11).
- **No identifying header** (`Lem-Guest-Email` or a forwarded-for naming the guest) in this
  phase. Apps do not read one, so it protects nothing; an unsigned header is forgeable by any local
  process and invites apps to trust it (ADR-0011 §6.4 says the same of its own); it would send the
  guest's address to code he does not control, a disclosure the accept page would have to add. A
  signed assertion is ADR-0011's phase 4 and can serve shares then. Open question Q2.
- **No attempt to defeat localhost trust** (a fake `X-Forwarded-For`, another loopback source
  address): most apps read the socket's peer, so it would fail for most and mislead about the rest.

## 8. Concurrency, limits and relay

| Limit | Value | Kind | Enforced by |
|---|---|---|---|
| People per app | 10 | Entitlement (ADR-0011 §10.1, existing row) | CP |
| Guest connections at once, per app | 8 | Entitlement (existing row) | CP |
| Guest connections per person, per app | 2 (two tabs) | Fixed (`GuestConnectionsPerPerson`) | CP |
| Open streams per guest connection | 64, as any connection | Fixed | Engine |
| Guest streams per app, all guests | 96 of the app's 128; the owner keeps 32 | Fixed, **new** | Engine |
| Guest streams per person, per app | 64 | Fixed, **new** | Engine |
| Guest app streams per engine | 256 of the 512; the owner keeps 256 | Fixed, **new** | Engine |
| Guest bytes received, not yet taken, all apps | 32 MiB of the soft 64 MiB | Fixed, **new** | Engine |

- Guest streams count in the existing limits too, so the totals (and descriptors) do not grow.
  Guests can refuse each other, never the owner his reserve nor a terminal anything. Publishing's
  visitor pool (ADR-0011 §6.7) is separate and unchanged.
- **Relay** is metered to the guest's own allowance, as for terminals [V
  `internal/cp/live/sharesapi.go:988`]; past it the guest gets STUN only. The owner's allowance is
  never spent by a guest.
- **Direct only:** the stricter of the owner's effective setting for the app and the guest's own
  default (ADR-0010 §6.4, S-20).
- **The owner's uplink** is not metered or capped per share (non-goal). A guest downloading
  heavily is visible in presence and can be disconnected.

## 9. Visibility, revocation, audit

### 9.1 Presence

- The engine lists in `attached_by` every connection to an app that has had a stream admitted, with
  `mode: "use"`, the owner's included, until its lease ends. One entry per connection, not per
  request, so presence does not churn; changes bump `inventory_seq` (debounced 1 s).
- The owner's app tab and the Sharing page show who is connected; guests see the owner and each
  other (ADR-0010 §14 item 7). Disconnect one person is `policy.revoke{permit_ids}`, as today.
- There is no in-app join line: Lem cannot draw inside an app. The owner's notices are ADR-0010
  §8.3's (a grant notice; the first connection).

### 9.2 Revocation and expiry

| Event | What closes | Bound |
|---|---|---|
| Stop sharing, leave, block, takedown | `policy.revoke{grants}` → the engine deletes the grant and closes every lease under it → every open request is cancelled, WebSocket closed and streamed response (SSE) ended; the next request is refused | Seconds when healthy |
| Disconnect one person | `policy.revoke{permit_ids}` | Seconds |
| CP cannot reach the engine | No `lease.extend` | ≤ 300 s |
| Expiry | Engine timer at `not_after`, CP time | At `not_after` |
| Machine offline at revocation | Reconciliation before any routing | Before the next connection |
| Program changed | Guest requests refused; open WebSockets of the old program died with it | Next request |

### 9.3 Audit

ADR-0010 §8.5's `share.*` events, with resource kind `app` and role `app.user`; `share.updated`
for a `repin`; `share.connected` and `share.disconnected` per guest connection, never per request.
The engine journals the admission once per permit and app [V `streams.go:40-64`]; it records no
paths, queries or bodies.

## 10. Wire and schema

### 10.1 Control version 4

The engine offers `proto: [1, 2, 3, 4]`; the CP offers 4 only with sharing on (cumulative, as
2 and 3). Version 4 defines:

- `share.grant` on an `app_` target with role `app.user` (version 2 engines accept it but the CP
  never sends it below 4), and `args.repin?: true`, valid only on an update of an app grant;
- `inventory.snapshot.grants[].held?`: `"listener_changed"`;
- `inventory.snapshot.attached_by[].resource`: any `resource_id`, and `mode` `"use"` (apps only);
- the engine's refusal of app guest permits and app `share.grant` on a session below 4, and of
  `CONNECT`, `TRACE` and `TRACK` on every app stream (any session).

**Older engines.** For a machine whose session is below 4, accepting or confirming an app share is
`engine_outdated` and the share waits `accepted` (ADR-0010 §17 item 3, §18 item 4); the dialog says
"nas runs Lem Engine 0.1.8. Sharing apps needs 0.1.N or later." Guest connections to it are the
uniform `not_found`. An app grant on such an engine can only come from a CP that sent one; the next
reconciliation revokes it unless the CP holds it active.

**Dashboards.** The dashboard and the CP are one build; a tab from an older build reloads on the
frame's `ready` build check. No change to the frame channel: an app guest connection carries no
`offer.mode`.

### 10.2 Browser ↔ control plane (`docs/protocol/messages.md`, with the code)

- `share.create.request`: `resource` may be an `app_` ID with role `app.user`; any other pairing
  is `bad_request`; an app on a deployment without `app_sharing` is `not_found`.
- `share.confirm.request.role` and `share_role` gain `"app.user"`.
- `share_item.resource` becomes a `resource_id`; it gains `upstream?` `{port, family}` (apps, both
  parties: the guest's frame needs it for `init`) and `held?` `"listener_changed"`.
- `presence.response.attached_by[]`: `resource_id`, mode `"use"`.
- `connection.create.response.mode` stays absent for app connections.
- New `share.repin.request`: `POST /v1/shares/{share_id}/repin` → 200 `share.response`; owner
  only (else `not_found`), fresh step-up (`reauth_required`), `conflict` unless active and held,
  `engine_outdated`, `unavailable` as the confirm.
- `me.response` gains `app_sharing?: true`.

### 10.3 Migration 16

SQLite cannot change a `CHECK`, so migration 16 rebuilds `shares` in one transaction: a new table
identical but for `resource_kind IN ('terminal', 'app')`, `role IN ('terminal.viewer',
'terminal.typist', 'app.user')` and `CHECK ((resource_kind = 'terminal') = (role <> 'app.user'))`;
every row copied; the old table dropped; the new one renamed; its ten indexes created again. No
table references `shares` (`reports.subject_grant_id` and `audit_events.grant_id` carry no foreign
key [V `internal/cp/store/migrations.go:378`, `:443`]). Migrations 1 to 15 are unchanged and keep
their checksums. No new `end_reason`: a changed program holds a share, it does not end it.

## 11. Interface

Vocabulary: "app", "Workspace", "Lem Engine". `lemhost.app` is never shown.

- **Where.** "Share…" on an app's Details dialog and its Workspace tab menu, exactly where
  terminals have it [V `web/dashboard/src/components/dialogs/ResourceDialog.tsx:371-381`,
  `components/workspace/Panes.tsx:160-175`]. One Share dialog per resource; for an app, publishing's
  "General access" comes below it later (ADR-0010 §8.1).
- **The dialog.** Title `Share "grafana" on nas`. People: email, or Create a link. Access: the text
  **Can use**, no menu. Ends: 1 hour to 90 days, 7 days by default. Above Invite, always:

  > People you share *grafana* with can use it as you can from *nas*. The app sees their visits as
  > yours, from *nas* itself, and Lem can't limit what they do inside it:
  > - if it has no sign-in of its own, or trusts visits from its own machine (many dev servers,
  >   notebooks and admin panels do), they get full use of it;
  > - some apps let visitors run commands or read files on *nas*;
  > - everyone you share it with uses the same app and can see what it shows.
  >
  > Never share it because someone contacted you offering help or support.

  Plus one line when it applies: "Served by the user *root* on nas, not by you." / "If another
  program starts serving port 3000, their access pauses until you let it continue." / "Lem can't
  see which program serves this port." Email invitations then re-authenticate (§18).
- **Not available.** Engine too old: as §10.1. Deployment without `app_sharing`: "Sharing apps
  isn't available on this Lem server."
- **Accept page.** As for terminals, with: "What: app *grafana* on Alice's machine *nas*.
  Access: Can use: you use this app as Alice can. Alice and her app can see what you do in it.
  It runs in your browser like any website Alice runs; Lem never asks you to sign in inside it."
- **Guest's Shared with me and Workspace.** Listed with "Can use". The tab reads
  `grafana · Alice's nas` with the "Someone else's app" mark, "Shared by Alice · Can use" and who
  else is here. Paused: "This app changed on Alice's machine. It's paused until Alice lets it
  continue." Ended: "Alice stopped sharing *grafana*." or "Your access to *grafana* expired.",
  **Close tab**. Shared apps never appear in the guest's own Apps list (ADR-0010 design §3.6).
- **Owner's tab and Sharing page.** "Shared ● Bob (using)"; `⋯` on a person: Disconnect · Stop
  sharing with Bob. Held: "Paused for guests: another program now serves port 3000."
  **Continue sharing** (re-authenticate, `repin`) · **Stop sharing**.

## 12. Threats

| Attacker | Wants | Stopped by | Left over |
|---|---|---|---|
| Guest | Another port, loopback service, LAN host, the engine, a terminal | Fixed target and guard; path and method rules; one resource per permit (§6.3) | What the app itself reaches (its own proxying, SSRF, code execution) |
| Guest | More than a visitor of the app | Nothing to bypass: he is one | The app's own weaknesses; the copy names them |
| Guest | The owner's authentication in the app | Pools per user (§6.2) | Anything the app shares between all its visitors |
| Guest | Lock the owner out | Owner reserves (§8); revoke and disconnect | The owner's uplink |
| Guest | Keep access | Per-request admission, revocation, engine expiry, lease (§9.2) | What he already downloaded |
| Guest | Forge identity headers for the app | `Lem-*`, `X-Forwarded-*`, `Forwarded` stripped | — |
| App content (the owner, or whoever compromised the app) | The guest's session, dashboard, terminals, own apps | Cross-site frame, distinct labels, exact message checks, no permit by message (§7.1) | Same-site process sharing with the guest's own apps until a suffix listing (Q4) |
| App content | The guest's credentials or clipboard | Dashboard chrome marks the tab; no sign-in in frames | Phishing inside the frame, clipboard writes, downloads: as any website |
| Another guest | The first guest's data | Separate origins and browsers | Whatever the app shows every visitor |
| Another local user of the owner's machine | Take the shared port | UID pin (`foreign_listener`) | The check-to-connect window (ADR-0004 §4.2) |
| The owner's own mistake | A different program served to guests | Program pin (§5.2) | Same program, same arguments, different content |
| Passive CP | Content | DTLS end to end | Metadata (§6.4) |
| Compromised CP | Grant access | Nothing new: it is owner-equivalent today | As ADR-0002 §12; owner-signed grants stay LATER |
| CP database only | Grant access | Engine grant list; reconciliation | §18 item 6 |
| Network | Read or redirect | DTLS bound to the permit's `cnf`, host key | — |

## 13. Tests

Each `SECURE:` (Go) or `[secure]` (Playwright, vitest) test plants the attack and fails with its
control removed. Lanes: `probe` runs the Go probe; `chromium`, `firefox`, `webkit` run Playwright;
`scripts/runtime-e2e.sh` runs the frames against fakes.

| ID | Attack, expected result | Control | Where, lane |
|---|---|---|---|
| SA-01 | Share an app on a machine not yours, an app the engine did not report, `app.user` on a `trm_`, a terminal role on an `app_` → `not_found` / `bad_request`; app share on a same-site deployment → `not_found` | CP kind and site checks | `internal/cp/live` unit; probe |
| SA-02 | Guest permit for app X under a share of app Y, of a terminal, of another user, expired, tombstoned → refused | §6.1 | `internal/engine/resources` unit |
| SA-03 | On a version-2 and a version-3 session, an app guest permit and an app `share.grant` → refused | §10.1 gate | engine unit (plant: drop the gate, it admits) |
| SA-04 | Guest sends absolute-form, `//host`, `CONNECT`, `TRACE`, `TRACK`, a `Host`, `Lem-Visitor-Email`, `X-Forwarded-For`, `Forwarded`, a method override with a foreign `Origin` → refused or stripped; a recording upstream sees exactly what is allowed | §6.3 | `loopback` and `host` units; probe `TestSharingApps` |
| SA-05 | Owner then guest request → two upstream TCP connections; a connection-authenticating upstream never sees the guest on the owner's connection | Pools per user | `resources` unit (plant: one pool, it fails) |
| SA-06 | A guest opens streams until `busy`; the owner still opens 32 on that app and streams on another app; a second guest still opens his | Guest caps | `host` unit |
| SA-07 | Another program (same UID, other arguments) takes the port → guest `502 app changed`, `held` reported, owner served; original back → guest served; `repin` without re-authentication → `reauth_required`; with it → served | Program pin | `loopback` unit with real processes; probe |
| SA-08 | Stop sharing with a WebSocket, an SSE response and an upload open → all closed ≤ 5 s, next request refused; expiry with the CP stopped → closed at `not_after`; machine offline at revocation → revoked before routing | §9.2 | probe `TestSharingApps` |
| SA-09 | Guest grantee: `app.discover`, `app.create`, delete, rename, `share.grant`, the owner's share routes, another of the owner's apps or terminals → uniform `not_found` | Owner-only (ADR-0010 S-02) | probe |
| SA-10 | `[secure]` the guest's frame origin differs from the owner's; separate jar, IndexedDB, worker; no dashboard cookie on the frame's requests; top-level load of the label → refusal page | §7.1 | `sharing-apps.spec.ts`, three browser lanes |
| SA-11 | `[secure]` hostile shared app, as the guest: forged `fp`/`answer`/`state` to the dashboard, a permit request by message, framing the dashboard or the guest's own app label, top navigation, `Domain=lemhost.app` cookie flood then the guest's own app still works → each fails | §7.1 | `hostile.spec.ts` run as a guest, three browser lanes |
| SA-12 | `[secure]` the owner's tab lists the guest as using within 2 s; Disconnect closes him | §9.1 | `sharing-apps.spec.ts` |
| SA-13 | Owner's app set to direct only → the guest never relays | §8 | probe (as S-20) |
| SA-14 | Third connection per person, ninth per app → `limit_reached` | §8 | probe |
| SA-15 | Migration 16 keeps every terminal row and index; an `app` row with a terminal role violates the `CHECK` | §10.3 | `internal/cp/store` unit, checksum test |
| SA-16 | `[secure]` the dialog shows the §11 copy before Invite for every app, and the foreign-UID line when the app's pin is another UID | §11 | dashboard vitest |

## 14. Delivery

| PR | What | After | Engine release | Independent adversarial review |
|---|---|---|---|---|
| 0 | B-4, B-6, B-8 in the cross-site profile on the lab instance (owner and operations) | — | No | — (measurement) |
| 1 | **Frame move** `*.u.lem.gg` → `*.lemhost.app` (configuration, DNS, certificate, nginx, harness topology cross-site), the CP's site check and `me.app_sharing` | 0 | No | **Yes**: browser isolation |
| 2 | **Wire contract**: `messages.md`, `schema.json` for version 4 and §10.2; vectors | — | No | With 3 and 4 |
| 3 | **Engine** (version 4): pools per user, guest caps, `Lem-*` strip, method refusals, program pin and `repin`, app presence, the gate | 2 | **Yes** | **Yes**: admission, pools, pin, caps |
| 4 | **Control plane**: migration 16, apps in create, confirm, accept and guest connections, the version gate, `repin`, presence and share items | 2 | No | **Yes**: route-by-route with a grantee account |
| 5 | **Dashboard**: Share on apps, dialog and copy, accept page, guest tab and states, owner presence and held state, origin clearing on end | 4 | No | Review of the copy and `[secure]` vitests |
| 6 | **End to end**: probe `TestSharingApps`, `sharing-apps.spec.ts`, hostile-as-guest; gate green on every lane | 1, 3, 4, 5 | No | **Yes**: each test fails without its control |

PRs 1, 3 and 4 run in parallel once 2 lands (1 also needs 0). App sharing turns on in production
only after PR 6 and an engine release; until then the CP's version gate keeps it dark.

## 15. Non-goals

Public URLs or any edge (ADR-0011); per-path or per-method ACLs; a read-only app role; identity
headers or signed assertions to the app (ADR-0011 phase 4); per-share bandwidth caps; recording or
logging the guest's requests; a join line inside the app; sharing a port that is not connected as
an app; special treatment of any app, the operator's admin panel included; re-sharing; machine
sharing (ADR-0010 phase 3); a plugin system.

## 16. Alternatives rejected

| Alternative | Why not |
|---|---|
| Ship with no engine release, as ADR-0011 §20 planned | F1-F6: pooled owner connections, no owner reserve, forgeable `Lem-*`, no presence, any program on the port |
| A "view only" app role (`GET`/`HEAD` only) | Not a boundary (§4); misleads |
| Grant by port, so a reconnected app keeps its share | A new app on an old port would inherit guests; grants are by ID (ADR-0010 §5.1) |
| Pin the listening socket instead of the program | Every restart of a dev server would pause guests |
| End the share when the program changes | The owner restarting a different tool for a minute would force new invitations; a hold that clears by itself costs less |
| Tell the app who the guest is now | §7.2: protects nothing, forgeable, discloses the guest |
| A label per share (share ID in the origin) | Changes ADR-0003's fixed derivation for little: clearing the origin when a share ends gives the fresh start |
| Guests at top level on `lemhost.app`, as publications are (ADR-0011 §6.2) | A second runtime layout and a session hand-off; kept as the fallback if B-4, B-6 or B-8 fail |
| A separate guest stream pool beside the owner's | Raises the engine's total streams and descriptors; caps inside the existing pool do not |

## 17. Open questions for the owner

| # | Question | Recommended default |
|---|---|---|
| Q1 | Pause guests when a different program (or the same one with other arguments) serves the shared port? | **Yes**, with automatic resume and "Continue sharing" (§5.2) |
| Q2 | Tell the app who the guest is, with an unsigned header? | **No**, not until a signed assertion exists (§7.2) |
| Q3 | Self-hosted deployments whose frames are same-site with the dashboard: app sharing off? | **Off**, terminals still shareable; the deploy docs say how to add a second domain |
| Q4 | Apply to list `lemhost.app` on the public suffix list, to separate a shared app from the guest's own apps by site? | **Apply now; do not wait for it.** Check first, in PR 1's measurements, that listing changes no storage key of a label |

## 18. Changes to earlier decisions

Each gets a dated amendment note where it lives when this ADR is accepted.

| Where | Today | Becomes |
|---|---|---|
| ADR-0010 §11 phase 1b; ADR-0011 §20 step 4 | "Engine: none", "Engine release: No" | An engine release at control version 4 (§3, §10.1) |
| ADR-0010 §7.4, §14 item 3 | App sharing after the frame move | Unchanged; plus the site check on every deployment (§7.1) |
| ADR-0010 §6.2, §7.3 | Presence for terminals | Also apps, mode `use` (§9.1) |
| ADR-0004 §4.2 | One pool per app; strip `X-Lem-*`, `Forwarded`, `X-Forwarded-*` | One pool per (app, user); strip `Lem-*` too; refuse `CONNECT`, `TRACE`, `TRACK`; the program pin for guests |
| ADR-0004 §6.5 | No reserve against guests | Guest caps with owner reserves (§8) |
| ADR-0011 §6.4 | Strip `Lem-Visitor-*` on visitor connections | Strip `Lem-*` on every app request; add visitor headers after |
| ADR-0003 §8.4 | Startup refuses a suffix that is an ICANN-section public suffix (a private-section one unless `origin_suffix_owned` says it is the operator's own listing) | Also computes whether app sharing may be on (§7.1) |
| `docs/design/sharing.md` §4 | "Sharing apps with people who use Lem is coming." | §11's screens |
