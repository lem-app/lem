# ADR-0013: Sharing apps between Lem users

- **Status:** Proposed 2026-12-06. **Accepted 2026-12-07**, with the owner's rulings in §17 (Q1-Q3
  ruled, Q4 still open). **Partly built** (§14): the wire contract, control version 4 (#224); the
  frames' domain (#225, #228), live on `lemhost.app` from 2026-12-07 and on `lemhosted.app` since
  2026-12-09 (amended 2026-12-09); the control plane (#226); the
  engine (#227). **Pending:** the dashboard (#229, in review), the end-to-end suite (PR 6) and the
  engine release, 0.1.9. App sharing stays dark in production until then (§14).
  *Amended 2026-12-10:* all three are done: the dashboard (#229) and the end-to-end suite (#232)
  merged, and app sharing shipped in 0.1.9 (2026-12-07).
  *Amended 2026-12-07* to what was built and ruled, from the reviews app-sharing-engine-1 and -2,
  app-sharing-cp-1 and -2, frame-domain-move-1 and -2 and app-sharing-dashboard-1: each change is a
  dated note where it applies, and the sentences the build made false are corrected in place, marked
  "(amended 2026-12-07)". §1 is the tree before the build, as it was read.
  *Amended 2026-12-08:* [ADR-0011](0011-publishing-apps.md) (publishing) is withdrawn. Its
  sections this ADR cites for sharing (§10.1's limits table, §10.3's entitlements) stay in force;
  every mention of publishing, visitors or publishing's later phases below is history, marked
  where it reads as a plan.
  *Amended 2026-12-09:* the hosted frames domain is `lemhosted.app`: production's frames moved
  there from `lemhost.app` on 2026-12-09 ([`frame-domain.md`](../operations/frame-domain.md)), and
  `lemhost.app` is retired and kept registered. Present-tense statements naming the frames' domain
  are corrected in place, marked "(amended 2026-12-09)"; dated history, the PR plan, the rejected
  alternatives and the owner's rulings keep `lemhost.app`.
- **Date:** 2026-12-06 · **Deciders:** project owner
- **Number:** ADR-0009 is the post-quantum draft (PR #169) and ADR-0012 the admin dashboard; 0013
  is the next free number.
- **Scope:** ADR-0010's phase 1b: user A gives user B, both signed in to Lem, **"Can use"** on one
  of A's apps, by email or link, as terminals are shared today. Publishing to people without a Lem
  account stays ADR-0011. *(Withdrawn 2026-12-08: ADR-0011 is withdrawn and publishing is not
  planned.)*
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
   takes the port, guests are paused until it comes back or the owner lets it continue (§5). The
   app must be running to be shared (amended 2026-12-07, §5.2).
3. **The engine enforces**, as for terminals. The CP can revoke, never grant; a compromised CP is
   no more powerful than today (§6.4). New engine controls: per-user upstream connection pools,
   guest stream caps with an owner reserve, `Lem-*` stripped from every request, `CONNECT`,
   `TRACE` and `TRACK` refused, the program pin, presence for apps, and all of it only on a
   session at control **version 4** (§6).
4. **The guest's frame is the guest's own label** on `lemhosted.app` (amended 2026-12-09; decided
   as `lemhost.app`), cross-site with the dashboard,
   as ADR-0003 §3 already provides. App sharing still waits for the frame move and its browser
   measurements (ADR-0010 §7.4), and stays off on any deployment whose frames are same-site with
   its dashboard (§7.1).
5. **The app learns nothing new about the guest**: no identity header, no address. Guests look
   exactly like the owner to the app, and the dialog says so (§7.2).
6. **Limits:** the existing share rows (8 guest connections per app, 2 per person), plus fixed
   engine caps that keep a reserve for the owner (§8). Relay is the guest's own allowance (since
   ADR-0015 §8.4, the guest's shared allowance, apart from their own machines').
7. **Presence:** the engine reports each connection that is using an app; owner and guests see who
   is connected, as on terminals. **Stop sharing** closes every open request, WebSocket and
   event stream within seconds (§9). Disconnecting one person is not built, for apps or terminals
   (amended 2026-12-07, §9.1).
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
| F4 | The header filter strips `X-Lem-*` but not `Lem-*` [V `upstream.go:370-371`]; ADR-0011 §6.4 strips `Lem-Visitor-*` on visitor connections only | Once publishing adds `Lem-Visitor-Email`, an app that trusts it could be handed a forged one by a guest | Strip `Lem-*` from every app request, whoever sends it; ADR-0011 adds its headers after the strip (§6.3) *(ADR-0011 withdrawn 2026-12-08: the strip stands; no header is added after it)* |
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
| The app stops (nothing listens) | Requests fail `unavailable`, for everyone; the share stays. A new share or a repin is refused `unavailable` until it runs again; a renewal needs no running app (amended 2026-12-07) |
| Engine restart | Grants and pins persist in `state.json` (schema 3, amended 2026-12-07); `held` does not (§5.2) |
| Machine replaced or state lost | Grants gone; reconciliation ends the share (ADR-0010 §8.4) |

*Amended 2026-12-07 (#227, #226; review app-sharing-engine-1 divergence 1, app-sharing-cp-1
S3-5):* **schema 3**, not 2. Engines v0.1.7 and v0.1.8 read schema 2 and would load an app share
without its pin, so an app share's pin needs a schema of its own. Schema 3 is written only while the
engine holds an app share, and returns to 2 (or 1) without one. The rollback floor reads the schema
on disk, so a rollback to v0.1.7 or v0.1.8 is refused while an app share exists, and such an engine
that meets schema 3 anyway runs degraded (`newer_schema`), serving no grant. A schema-2 app share
without a pin, or a pin in a schema below 3, is dropped on decode. **End reasons:** an app deleted
from the machine ends its share `resource_gone`; every other loss (a degraded engine, whose empty
inventory says nothing of what was deleted, a replaced machine, lost state) ends it
`lost_on_machine`.

**The other-UID rule.** An app the owner approved for another UID (`docker-proxy`, `ollama`) or
pinned `none` (Docker DNAT) can be shared like any other. The dialog says whose listener it is
("served by the user *root* on nas, not by you"), because the owner's approval was for himself.

*Amended 2026-12-07 (#229, as being built; review app-sharing-dashboard-1 S2-2):* the dialog cannot
say whose listener it is: the inventory carries no pin kind or UID for an app, so the dashboard
cannot tell an app of the owner's from another user's or a `none`-pinned one. It shows one line for
every app instead (§11). Follow-up: report the pin kind (`uid`, `none`, program) in the inventory,
and bring the line back.

### 5.2 The program pin (guests only)

- **Identity.** A hash of the listening process's executable path, working directory and arguments
  (amended 2026-12-07), kept in the engine's state with the grant, never sent anywhere. Read only
  for a listener of the engine's own UID. Another user's or a `none`-pinned listener has no
  readable process: no program pin, the UID pin alone. (The dialog was to say "Lem can't see which
  program serves this port"; the dashboard cannot tell these apps apart, amended 2026-12-07, §11.)
- **When it is taken** (amended 2026-12-07). At `share.grant` for a new share, and at a repin, from
  the program serving the port then. **An app must be running to be shared or repinned:** when
  nothing of the app's listener UID listens on its port, or the program cannot be told, the engine
  refuses the grant or the repin `unavailable` (retryable) and records nothing; a refused repin
  keeps the old pin. No pin is ever taken later, at a dial, where a guest's timing would choose the
  program. A renewal of an existing share keeps its pin and needs no running app.
- **When it is checked.** At every guest dial, but resolved only when the listening socket differs
  from the one last resolved (an inode cache), so the scan runs once per restart of the app, not
  per request. A resolve that fails or exceeds discovery's bounds is a mismatch: guests fail closed.
- **On a mismatch** the guest's request gets `502` with the fixed text `app changed`; the grant is
  reported `held: "listener_changed"` (§10.1); the owner's own requests are untouched. When the
  original program serves the port again, the hold clears by itself.

*Amended 2026-12-07 (#227; reviews app-sharing-engine-1 S2-1, S2-2, S3-3, S3-4, S3-7, S3-12 and
app-sharing-engine-2 N1-N4), what the engine does:*

1. **The program** is the executable's absolute path, its working directory and its arguments,
   hashed with their lengths under a domain tag; the state keeps a salted hash of that and compares
   in constant time. The working directory is in it because most dev servers are started with the
   same command line in every project (`npm run dev`, `python manage.py runserver 8000`).
2. **Every listening socket that would take the dial** is resolved, not one: for each, the
   lowest-PID process of the engine's user that holds it, and all those holders must be the same
   program. With `SO_REUSEPORT` the kernel spreads connections over every co-listener, so a second
   program bound beside the pinned one holds the grant. A prefork server whose master holds every
   socket resolves to the master for each and keeps working.
3. **Linux** matches each LISTEN row's socket inode in `/proc/<pid>/fd` of the engine user's
   processes, in ascending PID order, and reads the holder's `exe` and `cwd` links (both must be
   absolute; a trailing " (deleted)" is dropped from both) and `cmdline`, then checks that the
   process still holds the sockets. **darwin** does not use the table's `so_last_pid`, which moves
   to whichever process last polled the listener: it walks the engine user's processes in
   ascending PID order and matches each socket descriptor to a row by socket handle and PCB
   generation (`soi_so` and `insi_gencnt` against the table's `xso_so` and `inp_gencnt`), then
   reads the path and the working directory (both absolute) and `kern.procargs2`, only for a
   process whose real and effective UID are the engine's and whose start time did not change during
   the reads.
   Both stop at discovery's bounds (8,192 processes, 65,536 descriptors) and fail closed.
4. **The resolve cache** is keyed by the listening sockets (inodes on Linux; handle and generation
   on darwin), up to 8 keys per app; a failure is kept 5 s, so a guest cannot make the engine scan
   more often than that per app.
5. **When it is checked:** at every new upstream connection of a guest's pool (the dial, on the
   tables the guard reads anyway), and at a guest's stream open at most once per second per (app,
   share). Within that second a held share is still refused, and a request on a pooled connection
   is not checked again; that connection was dialled to the pinned program.
6. **`held` is kept in memory**, not in `state.json`. After an engine restart nothing is held until
   a guest's request (or its dial) checks again; a changed program is then held, and an unknown one
   fails closed. A hold clears at the next check that finds the pinned program, a guest's or the
   engine's own every reconcile (30 s). A grant that becomes held has its guest's open streams on
   the app closed and its pooled connections dropped.
- **Continue sharing** is the owner's `share.grant` update with `repin: true` (re-authentication,
  as any `share.grant`): the engine pins what listens now. It widens access, so only the owner's
  operation can do it (ADR-0010 §6.2).
- **What it is not.** It is not a boundary against the owner's own processes, which can exec
  anything with any arguments. It catches the owner's mistake of running something else on a
  shared port. Arguments that change between restarts (a dev server started with other flags)
  pause guests until the owner continues. Open question Q1 (ruled yes, 2026-12-07).

*Amended 2026-12-07 (reviews app-sharing-engine-1 S3-5, S3-6, S3-9, S3-10, S3-12 and
app-sharing-engine-2 "a process that chdirs"):* **residuals of the pin**, also in §12:

- **Exec in place:** a process that execs another program and keeps its inherited listening socket
  keeps the socket's key, so the cached answer stands and the new program is served to guests until
  a re-resolve (an engine restart, a cache eviction).
- **A parent that hands the socket to different workers:** the lowest-PID holder is the parent, so
  what its workers run is not seen.
- **Processes that hold the socket for others** make the pin a no-op or a constant false alarm:
  `systemd --user` socket activation and systemfd (the supervisor is the holder, whatever it
  starts), rootless Docker's `rootlesskit` and podman's `rootlessport` (the forwarder holds every
  published port, so any container behind it passes), podman's `pasta` (its arguments name the
  container's network namespace, so every container restart holds the grant), and `go run` (a new
  temporary executable path at every run, so every restart holds).
- **Same path, arguments and directory, different content** (an edited script, a rebuilt binary at
  the same path) is the same program.
- **A false hold:** a process that changes its working directory after the share was made, once
  re-resolved (after an engine restart or a cache eviction); on darwin, a process whose working
  directory was removed (Linux drops the " (deleted)", so it keeps its pin). Both fail closed.
- **The scan's bounds on a busy desktop:** with many processes and descriptors of the owner's
  started before the app (browsers, IDEs), the scan can reach its bound before the app's PID. It
  fails closed: the share is refused `unavailable`, or its guests are held.
- **Idle pools:** one pool per (app, user, share), each keeping up to 4 idle connections for 90 s,
  outside the 512-stream budget.
- **Presence after a delete race:** an `app.delete` between a guest's admission and his presence
  entry leaves the deleted app in `attached_by` until that lease ends.
- **`held` after a restart** reaches the owner only once a guest has asked (item 6 above).

## 6. Enforcement

### 6.1 Admission (unchanged)

ADR-0010 §6.3 applies as built: the verifier and `admitGrant` both require the guest permit's `grt`
to name a live grant for that user, that app and `app.open`, unexpired in CP time, at every SYN.
Every HTTP request is its own stream, so every request is re-admitted [V
`streams.go:368-407`]; a revoked or expired grant refuses the next request and closes the lease.

### 6.2 New engine controls

1. **Pools per user.** The upstream transport is keyed by (app, principal subject); a guest's
   request never rides a connection opened for the owner or another guest (F2). As built (amended
   2026-12-07), a guest's key also carries his share: one pool per (app, user, share).
2. **Guest stream caps** (§8), checked before the dial, refused `busy` like ADR-0004 §6.5.
3. **Program pin** (§5.2).
4. **Presence** for app connections (§9.1).
5. **Version gate**: app guest permits and app `share.grant` only on a version-4 session (F1).

### 6.3 What a guest can send, and where it stops

A guest controls his own frame, so the engine assumes any SYN the permit allows.

| Attempt | Result | Control |
|---|---|---|
| Another port or host: absolute-form `http://h/`, `//h/x`, `CONNECT` authority | `invalid_argument` | Path must be `/…` and not `//` [V `internal/engine/host/streams.go:386-395`]; target and `Host` fixed to the literal upstream [V `upstream.go:209-221`] |
| `CONNECT`, `TRACE`, `TRACK` | **New:** refused `invalid_argument` for everyone. Browsers cannot send them (Fetch's forbidden methods), so nothing legitimate breaks; it stops a guest tunnelling through an app that is a forward proxy. As built (amended 2026-12-07): in any letter case, and a request whose method-override header (`X-HTTP-Method-Override`, `X-HTTP-Method`, `X-Method-Override`, any spelling) names one of them is refused too, for everyone. A query override (`?_method=CONNECT`) is not covered | `RefusedMethod` at the SYN and again in the upstream; `RefusedOverride` |
| Follow a redirect elsewhere | Never followed by the engine (ADR-0004 §4.2); a cross-origin `Location` becomes a link in a new tab (ADR-0003 §6.4) | unchanged |
| DNS rebinding, `Host` games | No name is resolved; `Host` is the literal address | unchanged |
| Another loopback service, the LAN, the engine | The guard dials only `127.0.0.1`/`::1` at the app's port and pinned UID [V `guard.go`]. The engine has no TCP listener (its local API is a Unix socket, P5) | unchanged |
| A terminal, another app, `shell`/`tcp`/`file` streams, machine operations, `app.discover`, re-sharing | Uniform `not_found`: one resource per permit, SYN types `terminal`/`http`/`websocket` only [V `internal/engine/host/router.go:98-104`], operations owner-only | unchanged |
| WebSocket to another target | Same target and guard; only `Cookie`, `Origin`, `Sec-WebSocket-Protocol` forwarded; `Origin` rule applies [V `upstream.go:259-308`] | unchanged |
| Forge `Lem-Visitor-Email`, `X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `X-Lem-*` | Stripped; **new:** every `Lem-*` too | §3 F4 |
| CSRF via a foreign `Origin` | Refused for unsafe methods and upgrades; the guest's own label is rewritten as the owner's would be | ADR-0003 §6.2 |
| Request smuggling | A `Content-Length` header in the SYN's headers is dropped (amended 2026-12-07: the SYN's own `contentLength` member sets the body's length, and Go never writes past it), hop-by-hop dropped, header values validated by `net/http` | unchanged |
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

- **Origin.** `https://a<core>.lemhosted.app` (amended 2026-12-09), `core` over (`cp_origin`, **guest's** user ID,
  machine ID, app ID) (ADR-0003 §3, unchanged). So it differs from the owner's label for the same
  app, from every resource of the guest's own, and from every other guest's. Its worker, cookie
  jar, Cache and IndexedDB are that origin's alone.
- **Cross-site with the dashboard.** On `lemhosted.app` (amended 2026-12-09) the dashboard's session cookie is never sent
  by the app, `Domain=lem.gg` flooding cannot evict it, and desktop Chromium and Firefox keep the
  app out of the dashboard's process (ADR-0003 §8.2). This is the gate of ADR-0010 §7.4, kept: the
  move first, after B-4, B-6 and B-8 in the cross-site profile; if they fail on a supported browser,
  app sharing waits for the owner's ruling.
- **Every deployment, not only hosted.** The CP turns app sharing on only when the registrable
  domain (public suffix list) of `cp_origin` differs from that of `LEM_ORIGIN_SUFFIX`. Otherwise
  share creation for an app is the uniform `not_found` and `me.response` has no `app_sharing`.
  Terminal sharing is unaffected. Open question Q3 (ruled: off, 2026-12-07).

*Amended 2026-12-07 (#225, #226, #228; reviews frame-domain-move-1 S2-2, S3-1, app-sharing-cp-1
S3-1, S3-2):* **one gate**, `Config.AppSharing()`: sharing between users is on **and** the frames
are cross-site with the dashboard. The site check compares the dashboard host's registrable domain
with a **label host's** (not the suffix's, so an owned listing of the suffix keeps the gate on), and
says cross-site only if they differ both under the whole public suffix list and under its ICANN
section alone (a browser whose list lacks a private-section entry joins what the binary's list
splits). Anything it cannot place (an IP literal, `localhost`, a single label) is same-site. The
routes (create, confirm, repin, a guest's connection and its lease), `me.response.app_sharing` and
the startup log all read that one method. **Turning the gate off** (a configuration change, so a
control-plane restart) makes nothing new for an app: no grant, repin or guest permit. App shares
stay listed, an active one stays `active`, with no access; the engines keep their grants, which no
permit can then use. Ending them (`sharing_off`) is not built.
- **Same-site with the guest's own apps.** All labels share `lemhosted.app` (amended 2026-12-09),
  which is not on the public suffix list. A shared app can set native `Domain=lemhosted.app` cookies (label hosts strip
  `Cookie` and accept 1 MB headers, and app cookies live in each worker's jar, so this floods
  nothing that matters [A, test SA-11]), and it may share a process with the guest's own app frames
  (Spectre-class reads, ADR-0003 §7). Listing the frames' domain removes both; open question Q4.
  *Amended by [ADR-0014](0014-resources-in-their-own-tab.md) (accepted 2026-12-07):* with own tabs,
  this still holds (no Lem credential on a label host is a cookie), and a listing turns own tabs for
  apps off.

*Amended 2026-12-07 (#225, #228; reviews frame-domain-move-1 S2-2, S3-6, S3-7, item 7 and
frame-domain-move-2 N1):*

- **Q4 and the code.** A listing of the frames' domain (`lemhosted.app`, amended 2026-12-09) is safe with the control plane only once the
  configuration says the suffix is the operator's own listing: `origin_suffix_owned`
  (`LEM_ORIGIN_SUFFIX_OWNED=yes` in the bundle's `lem.env`), set before any release carries the
  listing. Without it, startup refuses a suffix that is a private-section public suffix; a suffix in
  the ICANN section is refused whatever the flag says (ADR-0003 §8.4). Q4 itself stays the owner's.
- **The old suffix.** After the move, sign-out (ADR-0003 §9.4) cannot clear what the old
  `*.u.lem.gg` origins kept, app session jars included: nothing serves those hosts to load
  `/__bb/clear` from.
  *Amended 2026-12-09:* the second move (`*.lemhost.app` → `*.lemhosted.app`) leaves the same
  residual on `*.lemhost.app`: what browsers hold for those origins, a guest's app jars included,
  is unreachable and sign-out cannot clear it. `lemhost.app` stays registered and serves nothing,
  so that nobody else can ever serve those origins (ADR-0003 §8.2).
- **Measured: WebKit keeps a cross-site frame's `localStorage` for one browser session.** An app
  that keeps its login there signs its user out at every Safari restart; cookie jars and IndexedDB
  survive. The owner accepted this cost, and hand-tested Safari (macOS) and iOS on 2026-12-07,
  after the production move.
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
  signed assertion was ADR-0011's phase 4 (withdrawn 2026-12-08 with it; none is planned). Open
  question Q2 (ruled no,
  2026-12-07; as built, the control plane sends no `display` name on an app grant, and the engine
  keeps none).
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
| Guest bytes received, not yet taken, per app (amended 2026-12-07) | 12 MiB of the app's 16 MiB | Fixed, **new** | Engine |

*Amended 2026-12-07 (#227; review app-sharing-engine-1 divergence 2):* **two byte caps** beyond the
table's first draft. Per app, guests together hold at most 12 MiB of the app's 16 MiB of received,
not yet taken bytes, so their frames can never fill the app's budget and refuse the owner's. Engine
wide, 32 MiB is also a hard ceiling for guests: a guest's frame that would take them past it is
refused unless its stream holds under the per-stream floor (64 KiB), so guests hold at most 32 MiB
plus 256 floors, 48 MiB, under the 64 MiB at which the owner's new app streams would be refused.
The person row has no byte cap: one guest can take an app's 12 MiB from the others (accepted).

- Guest streams count in the existing limits too, so the totals (and descriptors) do not grow.
  Guests can refuse each other, never the owner his reserve nor a terminal anything. Publishing's
  visitor pool (ADR-0011 §6.7) is separate and unchanged. *(Withdrawn 2026-12-08 with ADR-0011:
  there is no visitor pool.)*
- **Relay** is metered to the guest's own allowance, as for terminals [V
  `internal/cp/live/sharesapi.go:988`]; past it the guest gets STUN only. The owner's allowance is
  never spent by a guest. (The owner confirmed this, 2026-12-07.) Superseded in part by ADR-0015
  §8.4 (O-11): every connection through a share is metered to the guest's **shared** allowance
  and relays under a second handle, the guest's shared one, so an app that harvests the guest's
  credentials cannot spend the relay quota or allowance of the guest's own machines. The owner's
  allowance is still never spent by a guest.
- **Direct only:** the stricter of the owner's effective setting for the app and the guest's own
  default (ADR-0010 §6.4, S-20).
- **The owner's uplink** is not metered or capped per share (non-goal). A guest downloading
  heavily is visible in presence and can be disconnected (amended 2026-12-07: not built; the owner
  can stop sharing with him, §9.1).

## 9. Visibility, revocation, audit

### 9.1 Presence

- The engine lists in `attached_by` every connection to an app that has had a stream admitted, with
  `mode: "use"`, the owner's included, until its lease ends. One entry per connection, not per
  request, so presence does not churn; changes bump `inventory_seq` (debounced 1 s).
- The owner's app tab and the Sharing page show who is connected; guests see the owner and each
  other (ADR-0010 §14 item 7). Disconnect one person is `policy.revoke{permit_ids}`, as today.
- There is no in-app join line: Lem cannot draw inside an app. The owner's notices are ADR-0010
  §8.3's (a grant notice; the first connection).

*Amended 2026-12-07 (#226, #227, #229; reviews app-sharing-cp-1 divergence 3,
app-sharing-dashboard-1 S3-2):* **Disconnect one person is not built**, for apps or terminals: the control plane has no
route that sends `policy.revoke{permit_ids}` for one person's connections. The owner ends a person's
access with Stop sharing. A follow-up. Presence as built: the engine lists app entries (mode `use`)
only on a version-4 session, and the control plane passes them on only from one.

### 9.2 Revocation and expiry

| Event | What closes | Bound |
|---|---|---|
| Stop sharing, leave, block, takedown | `policy.revoke{grants}` → the engine deletes the grant and closes every lease under it → every open request is cancelled, WebSocket closed and streamed response (SSE) ended; the next request is refused | Seconds when healthy |
| Disconnect one person | `policy.revoke{permit_ids}` (amended 2026-12-07: not built, §9.1) | Seconds |
| CP cannot reach the engine | No `lease.extend` | ≤ 300 s |
| Expiry | Engine timer at `not_after`, CP time | At `not_after` |
| Machine offline at revocation | Reconciliation before any routing | Before the next connection |
| Program changed | Guest requests refused; open WebSockets of the old program died with it. As built (amended 2026-12-07), the engine also closes the held guest's open streams on the app and drops his pool | Next request, or the next dial (§5.2) |

### 9.3 Audit

ADR-0010 §8.5's `share.*` events, with resource kind `app` and role `app.user`; `share.updated`
for a `repin`; `share.connected` and `share.disconnected` per guest connection, never per request.
The engine journals the admission once per permit and app [V `streams.go:40-64`]; it records no
paths, queries or bodies.

*Amended 2026-12-07 (#226; review app-sharing-cp-1 divergences 4-6):* `share.updated` is recorded
with the reason `repin`, the owner as actor, in the same transaction that clears `held` (or keeps
it, when the engine reported it held again since the repin was sent).
`share.connected` is recorded per guest connection. **`share.disconnected` is not built**, for apps
or terminals (ADR-0010 debt): a follow-up. Changes of `held` are not audited; the engine journals
them.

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
reconciliation revokes it whatever the CP holds (amended 2026-12-07; it said "unless the CP holds it
active").

*Amended 2026-12-07 (#226; reviews app-sharing-cp-1 S2-1, S2-2, S3-5, app-sharing-cp-2 S3-A):*

- **Below 4, before routing.** When a session below 4 authenticates, the CP revokes
  (`policy.revoke{grants}`) every active app share's grant of that machine, by the CP's own IDs,
  before the session is routable; the first snapshot's reconciliation then revokes any app grant
  the engine still reports and ends every active app share of the machine `lost_on_machine`. Its
  opened app guest connections are closed, not extended. A degraded engine's shares end
  `lost_on_machine` too.
- **A guest permit goes only to the engine session it was minted on.** A guest connection created
  but not yet opened (terminal or app) is rejected, and its permit revoked, if the machine's engine
  reconnected in between, even at version 4; the dashboard retries with a fresh connection.
- **The dialog's version** is the engine release that ships version 4: "Sharing apps needs v0.1.9
  or later" (#229, as being built).

**Dashboards.** The dashboard and the CP are one build; a tab from an older build reloads on the
frame's `ready` build check. No change to the frame channel: an app guest connection carries no
`offer.mode`.

### 10.2 Browser ↔ control plane (`docs/protocol/messages.md`, with the code)

- `share.create.request`: `resource` may be an `app_` ID with role `app.user`; any other pairing
  is `bad_request`; an app on a deployment without `app_sharing` is `not_found`.
- `share.confirm.request.role` and `share_role` gain `"app.user"`.
- `share_item.resource` becomes a `resource_id`; it gains `upstream?` `{port, family}` (apps: to the
  owner, and to the grantee only while the share is active, amended 2026-12-07; the guest's frame
  needs it for `init`) and `held?` `"listener_changed"` (an active share's, to both parties).
- `presence.response.attached_by[]`: `resource_id`, mode `"use"`.
- `connection.create.response.mode` stays absent for app connections.
- New `share.repin.request`: `POST /v1/shares/{share_id}/repin` → 200 `share.response`; owner
  only (else `not_found`), fresh step-up (`reauth_required`), `conflict` unless active and held,
  `engine_outdated`, `unavailable` as the confirm.
- `me.response` gains `app_sharing?: true`.

*Amended 2026-12-07 (#226, #227; reviews app-sharing-cp-1 divergence 6, app-sharing-engine-2 N1):*
503 `unavailable` on `share.confirm.request` and `share.repin.request` means the machine is offline
or does not answer, **or the app is not running or its program cannot be told** (the engine
refuses the grant or repin `unavailable`, §5.2). A retry after `unavailable` is safe. A repin
retried after one that succeeded (its answer lost) is `conflict`, since the share is no longer held:
the dashboard re-reads the share. When the engine answers a repin `succeeded` the CP clears `held`
at once, unless a snapshot reported it held since the repin was sent; the engine's next snapshot is
the authority either way. **Not built** (follow-up): an ex-grantee still sees the app's current
label and the machine's current alias on a share that ended, as for terminals.

### 10.3 Migration 16

SQLite cannot change a `CHECK`, so migration 16 rebuilds `shares` in one transaction: a new table
identical but for `resource_kind IN ('terminal', 'app')`, `role IN ('terminal.viewer',
'terminal.typist', 'app.user')` and `CHECK ((resource_kind = 'terminal') = (role <> 'app.user'))`;
every row copied; the old table dropped; the new one renamed; its ten indexes created again. No
table references `shares` (`reports.subject_grant_id` and `audit_events.grant_id` carry no foreign
key [V `internal/cp/store/migrations.go:378`, `:443`]). Migrations 1 to 15 are unchanged and keep
their checksums. No new `end_reason`: a changed program holds a share, it does not end it.

*Amended 2026-12-07 (#226; review app-sharing-cp-1 S3-8):* the new table also has a `held` column
(`'listener_changed'` only, only on an active app share, cleared by every change of state), so it
is "identical but for" the kind, the role, their pairing and `held`. **Migration 16 is
forward-only:** an older control plane refuses a database at 16 (`ErrNewerSchema`), so rolling the
control plane back means restoring the database backup taken before the deploy, losing the shares
made since. Take one first.

## 11. Interface

Vocabulary: "app", "Workspace", "Lem Engine". The frames' domain (`lemhosted.app`, amended
2026-12-09) is never shown.

- **Where.** "Share…" on an app's Details dialog and its Workspace tab menu, exactly where
  terminals have it [V `web/dashboard/src/components/dialogs/ResourceDialog.tsx:371-381`,
  `components/workspace/Panes.tsx:160-175`]. One Share dialog per resource; for an app, publishing's
  "General access" comes below it later (ADR-0010 §8.1). *(Withdrawn 2026-12-08 with ADR-0011: no
  "General access" is planned.)*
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
  `grafana · Alice's nas` with the "Shared with you" mark, "Shared by Alice · Can use" and who
  else is here. Paused: "This app changed on Alice's machine. It's paused until Alice lets it
  continue." Ended: "Alice stopped sharing *grafana*." or "Your access to *grafana* expired.",
  **Close tab**. Shared apps never appear in the guest's own Apps list (ADR-0010 design §3.6).
- **Owner's tab and Sharing page.** "Shared ● Bob (using)"; `⋯` on a person: Disconnect · Stop
  sharing with Bob. Held: "Paused for guests: another program now serves port 3000."
  **Continue sharing** (re-authenticate, `repin`) · **Stop sharing**.

*Amended 2026-12-07 (#229, as being built; review app-sharing-dashboard-1 S2-1, S2-2, S3-1, S3-2):*

- **One pause line, always shown**, below the copy above and above Invite, in place of the three
  lines "when it applies": "If what serves port 3000 changes, their access pauses until you let it
  continue. Lem can't check this for an app run by another user or in a container." The inventory
  carries no pin kind or UID for an app, so the dashboard cannot tell which line applies (§5.1).
  "Served by the user *root* on nas, not by you." is not shown until the inventory reports the pin
  kind (follow-up).
- **The guest's paused text:** "The app changed. Waiting for Alice to continue sharing." The owner's
  held text says the program changed, not "another program" (a restart with other arguments or from
  another directory holds too): "Paused for guests: the program on port 3000 changed."
- **No "engine needs an update" state for the guest:** a guest's connection to an app whose engine
  session is below 4, or on a deployment with app sharing off, is the uniform `not_found`, like an
  ended share.
- **No Disconnect** on a person (§9.1): the owner's `⋯` has Stop sharing only.
- **The invitation** says the guest gets access straight away only if the app is running: an email
  invitation's acceptance gives access through `share.grant`, which the engine refuses while the app
  is not running (§5.2); the share then waits `accepted` for the owner to give access, and nothing
  retries it when the app starts. "You get access straight away if the app is running. Otherwise
  Alice gives it to you once it is."

## 12. Threats

| Attacker | Wants | Stopped by | Left over |
|---|---|---|---|
| Guest | Another port, loopback service, LAN host, the engine, a terminal | Fixed target and guard; path and method rules; one resource per permit (§6.3) | What the app itself reaches (its own proxying, SSRF, code execution) |
| Guest | More than a visitor of the app | Nothing to bypass: he is one | The app's own weaknesses; the copy names them |
| Guest | The owner's authentication in the app | Pools per user (§6.2) | Anything the app shares between all its visitors |
| Guest | Lock the owner out | Owner reserves (§8); revoke and disconnect (amended 2026-12-07: Stop sharing; Disconnect is not built, §9.1) | The owner's uplink |
| Guest | Keep access | Per-request admission, revocation, engine expiry, lease (§9.2) | What he already downloaded |
| Guest | Forge identity headers for the app | `Lem-*`, `X-Forwarded-*`, `Forwarded` stripped | — |
| App content (the owner, or whoever compromised the app) | The guest's session, dashboard, terminals, own apps | Cross-site frame, distinct labels, exact message checks, no permit by message (§7.1) | Same-site process sharing with the guest's own apps until a suffix listing (Q4) |
| App content | The guest's credentials or clipboard | Dashboard chrome marks the tab; no sign-in in frames | Phishing inside the frame, clipboard writes, downloads: as any website |
| Another guest | The first guest's data | Separate origins and browsers | Whatever the app shows every visitor |
| Another local user of the owner's machine | Take the shared port | UID pin (`foreign_listener`) | The check-to-connect window (ADR-0004 §4.2) |
| The owner's own mistake | A different program served to guests | Program pin (§5.2) | Same program, same arguments, different content. Amended 2026-12-07 (§5.2's residuals): an exec in place that keeps the listening socket; a parent that hands the socket to different workers; a process that holds the socket for others (`systemd --user` socket activation, systemfd, rootless Docker's `rootlesskit`, podman's `rootlessport` and `pasta`, `go run`'s temporary path), which makes the pin a no-op or a constant false alarm |
| The owner's own setup (amended 2026-12-07) | No attacker: availability | The pin fails closed | False holds: a process that changes directory after the share was made; on darwin, one whose directory was removed; the scan's bounds on a busy desktop. After an engine restart `held` reaches the owner only once a guest asks (§5.2) |
| A guest (amended 2026-12-07) | Exhaust the engine's descriptors | Stream caps (§8) | Idle pools per (app, user, share), up to 4 connections each for 90 s, outside the stream budget |
| A guest (amended 2026-12-07) | Tunnel through an app that honours method overrides | `CONNECT`, `TRACE`, `TRACK` and overrides naming them refused (§6.3) | A query override (`?_method=`) |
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
| SA-11 | `[secure]` hostile shared app, as the guest: forged `fp`/`answer`/`state` to the dashboard, a permit request by message, framing the dashboard or the guest's own app label, top navigation, `Domain=` cookie flood on the frames' domain then the guest's own app still works → each fails | §7.1 | `hostile.spec.ts` run as a guest, three browser lanes |
| SA-12 | `[secure]` the owner's tab lists the guest as using within 2 s; Disconnect closes him | §9.1 | `sharing-apps.spec.ts` |
| SA-13 | Owner's app set to direct only → the guest never relays | §8 | probe (as S-20) |
| SA-14 | Third connection per person, ninth per app → `limit_reached` | §8 | probe |
| SA-15 | Migration 16 keeps every terminal row and index; an `app` row with a terminal role violates the `CHECK` | §10.3 | `internal/cp/store` unit, checksum test |
| SA-16 | `[secure]` the dialog shows the §11 copy before Invite for every app, and the foreign-UID line when the app's pin is another UID | §11 | dashboard vitest |

*Amended 2026-12-07 (#227, #229; reviews app-sharing-engine-1 and -2, app-sharing-dashboard-1 S2-2,
S3-2):*

- **SA-04** also sends method-override headers naming `CONNECT`, `TRACE` or `TRACK` (refused).
- **SA-07** also covers: the same arguments from another working directory; a second program bound
  beside the pinned one with `SO_REUSEPORT` (held); a prefork master with a worker of other
  arguments (served); a grant or repin with nothing listening (refused `unavailable`, nothing
  kept); a renewal with the app stopped (kept, pin unchanged).
- **SA-12** has no Disconnect to test (§9.1): the owner's tab lists the guest as using within 2 s,
  and Stop sharing closes him.
- **SA-16** is: the dialog shows the §11 copy and the pause line before Invite for every app, on
  every path to Invite. The foreign-UID part waits for the inventory to report the pin kind
  (§5.1, §11).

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

*Status 2026-12-07:*

| PR | State |
|---|---|
| 0 | B-4, B-6, B-8 automated in the harness's cross-site profile on Chromium, Firefox and WebKit (`frame-site.spec.ts`); Safari (macOS) and iOS by hand on 2026-12-07, after the production move (§7.1) |
| 1 | Merged: #225, with its follow-ups #228. Production frames on `lemhost.app` from 2026-12-07; *amended 2026-12-09:* on `lemhosted.app` since 2026-12-09 |
| 2 | Merged: #224 |
| 3 | Merged: #227 (not yet released) |
| 4 | Merged: #226 |
| 5 | #229, in review |
| 6 | Not started |
| Release | Lem Engine 0.1.9, after 6 |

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

*Amended 2026-12-07, the owner's rulings:*

- **Q1: yes.** Guests pause when the program serving the port changes (exe, working directory or
  arguments, §5.2), with automatic resume and Continue sharing.
- **Q2: no.** No identity header to the app.
- **Q3: off.** App sharing is off wherever the frames are same-site with the dashboard (§7.1).
- **Q4: open**, still the owner's decision. If the frames' domain (`lemhost.app` when asked,
  `lemhosted.app` since 2026-12-09) is listed, `origin_suffix_owned`
  (`LEM_ORIGIN_SUFFIX_OWNED=yes`) must be set before a control plane is built with a list that has
  the entry (`golang.org/x/net/publicsuffix`), or that control plane refuses to start (§7.1).
  *Amended by [ADR-0014](0014-resources-in-their-own-tab.md) (accepted 2026-12-07):* the owner ruled that
  `lemhost.app` stays off the public suffix list while own tabs for apps are wanted (ADR-0014 §20
  D2): a listing would make an app's `a` label cross-site with its tab shell's `t` label and undo
  own tabs' first-party storage. The recommendation above ("apply now") is superseded by that
  ruling.
- **Relay** stays metered to the guest's own allowance (§8), confirmed; since ADR-0015 §8.4, to
  the guest's shared allowance, under the guest's shared handle.
- **WebKit's session-only `localStorage`** for cross-site frames is accepted (§7.1).

## 18. Changes to earlier decisions

Each gets a dated amendment note where it lives when this ADR is accepted.

*Amended 2026-12-07:* the ADR-0003 §8.4 row is done (ADR-0003 §8.4 carries its note), and ADR-0003
§8.2, ADR-0006 §5 and ADR-0010 §7.4 carry status notes on the frame move, dated 2026-12-06, which
still say production's move is pending. The other rows' notes, and those status lines, are not
updated yet: a follow-up. The ADR-0004 §4.2 row is now "one pool per (app, user, share)", the
program pin as §5.2 amends it, and the method refusal with its override headers (§6.3).

| Where | Today | Becomes |
|---|---|---|
| ADR-0010 §11 phase 1b; ADR-0011 §20 step 4 | "Engine: none", "Engine release: No" | An engine release at control version 4 (§3, §10.1) |
| ADR-0010 §7.4, §14 item 3 | App sharing after the frame move | Unchanged; plus the site check on every deployment (§7.1) |
| ADR-0010 §6.2, §7.3 | Presence for terminals | Also apps, mode `use` (§9.1) |
| ADR-0004 §4.2 | One pool per app; strip `X-Lem-*`, `Forwarded`, `X-Forwarded-*` | One pool per (app, user); strip `Lem-*` too; refuse `CONNECT`, `TRACE`, `TRACK`; the program pin for guests |
| ADR-0004 §6.5 | No reserve against guests | Guest caps with owner reserves (§8) |
| ADR-0011 §6.4 | Strip `Lem-Visitor-*` on visitor connections | Strip `Lem-*` on every app request; add visitor headers after *(withdrawn 2026-12-08 with ADR-0011: no visitor headers)* |
| ADR-0003 §8.4 | Startup refuses a suffix that is an ICANN-section public suffix (a private-section one unless `origin_suffix_owned` says it is the operator's own listing) | Also computes whether app sharing may be on (§7.1) |
| `docs/design/sharing.md` §4 | "Sharing apps with people who use Lem is coming." | §11's screens |
