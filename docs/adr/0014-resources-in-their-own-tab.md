# ADR-0014: Resources in their own tab

- **Status:** Proposed 2026-12-07. Nothing is built.
- **Date:** 2026-12-07 · **Deciders:** project owner
- **Number:** ADR-0009 is the post-quantum draft (PR #169), ADR-0013 sharing apps; 0014 is the next
  free number.
- **Scope:** an app or a terminal, the user's own or shared with them, opened **in its own tab**: a
  top-level browser tab on the frame domain (hosted: `*.lemhost.app`), signed in, private to the
  people who may open the resource today. Nothing public: publishing (ADR-0011) stays postponed,
  and this ADR neither enables, depends on nor brings forward any part of it (§2 item 10).
- **Depends on:** ADR-0002 §4 (sessions), §9 (connect), §10 (lease and revocation); ADR-0003 §3
  (labels), §4 (topology, sandbox), §5 (messages), §6 (worker rules), §7 (residuals), §9.4
  (sign-out); ADR-0007 (re-authentication only at `cp_origin`); ADR-0010 §6.4, §6.5 (grantee rules,
  revocation bounds); ADR-0011 §6.2-§6.4 (the publication bootstrap, whose page design is reused);
  ADR-0013 §7.1 (cross-site gate, guest label, measured WebKit storage), §8 (limits).

Evidence marks: **[V path:line]** read in this tree at `d9b2c79`; **[to measure]** a browser
behaviour this repository has not measured, each one a step-0 measurement in §17 (M-n).

## 1. Context

**The motive.** WebKit keeps a cross-site frame's `localStorage` for one browser session only
(ADR-0013 §7.1, measured; the harness asserts it, [V `e2e/tests/specs/frame-site.spec.ts:185`]).
Since the frames moved to `lemhost.app`, cross-site with `app.lem.gg`, an app that keeps its login in
`localStorage` (a media server, say) signs its user out at every Safari restart, in the Workspace.
At top level the same storage is first-party and persists.

**What exists.**

- **Topology.** The dashboard `D` frames each resource on its own origin: `a<core>` for an app
  (connection frame at `/__bb/start`, content frame on the same origin, worker and jar), `r<core>`
  for a terminal (`/__bb/term`) (ADR-0003 §3, §4). `D` holds the session cookie, the signaling
  socket, every permit and the host key; the frame holds the certificate and the
  RTCPeerConnection, and acts only on `D`'s messages [V `internal/control/web/lem-frame.js:16-54`].
- **A frame does nothing at top level** (ADR-0003 §5, §6.1). The control plane (CP) serves an entry
  page only to `Sec-Fetch-Dest: iframe`, else the refusal page
  [V `internal/cp/serve/serve.go:284-288`, `:230-240`]; the frame script goes inert unless its
  parent is the top window and posts from `D`'s origin [V `lem-frame.js:116-119`, `:146`]; the
  worker sends every top-level document navigation to the network
  [V `internal/control/web/label-sw.js:582`]; the hostile-app test O-08 asserts it
  [V `e2e/tests/specs/hostile.spec.ts:174-192`].
- **Label hosts carry no cookie and no API.** nginx strips `Cookie` on every label host
  [V `deploy/nginx/templates/lem.conf.template:198-203`]; the CP answers a label host only with the
  runtime, and only `GET`/`HEAD` [V `internal/cp/server/server.go:439-440`, `serve.go:251-255`].
- **The session** is `__Host-lem_session`, `HttpOnly`, `Secure`, `SameSite=Lax`, host-only on
  `cp_origin` [V `internal/cp/auth/auth.go:61`, `:249-254`], idle 7 days, absolute 30 days
  [V `internal/cp/config/config.go:75-76`]. Cookie routes refuse `Sec-Fetch-Site` other than
  `same-origin`/`none`, require the exact `Origin` on non-`GET` and upgrades, and bind the page's user
  (`Lem-User`) [V `server.go:503-516`, `:569-584`]. A sign-in starts only from the user's own
  navigation, else a page with one "Continue" link [V `server.go:612-636`].
- **Leases.** The CP extends a connection's 300 s lease every 120 s while its user is active, its
  session valid and **the signaling socket that opened it** still connected; logout and session
  expiry revoke that session's connections by `permit_ids` (ADR-0002 §10, [V
  `docs/adr/0002-identity-enrollment-and-connection-permits.md:728-736`, `:749-752`]).
- **Program copy** (OSC 52) is allowed per browser, per user and machine, in `D`'s `localStorage`
  (`lem.workspace.copy.v1.<user>.<machine>`), set only in `D`'s chrome; the frame can only ask
  [V `web/dashboard/src/runtime/program-copy.ts:16-39`].
- **The app content always starts at `/`** [V `internal/control/web/app-frame.js:126`].
- **ADR-0003 §12 reserves `r<core of an app>`** for an app's future Lem-only runtime origin: unused,
  and it cannot collide with a terminal's (ADR-0003 §3).
- **ADR-0011 §6.2** designs a top-level bootstrap for publications on `lemhosted.app`: Lem's page at
  top level holds the connection and frames the app on the same origin. It is not built.

## 2. Decision (summary)

1. **Where the tab lives.** A terminal's tab is its own label, `r<core>`. An app's tab is the app's
   reserved runtime label, `r<core>` of that app: Lem's **tab shell** at top level holds the bar and
   everything `D` holds today, and frames the app's `a<core>` exactly as `D` does. `a<core>` and
   `r<core>` are same-site on `lemhost.app`, so the app's storage under the shell is its first-party
   storage [to measure, M-1], while app script cannot reach the shell (§3).
2. **First credential (Q1).** Only a same-origin `POST /v1/tabs` on `cp_origin`, from the
   dashboard's own chrome, mints a code: single use, 60 s, bound to the session, user, resource,
   share and label host, carried in the URL fragment and exchanged at the label host. Every `GET` is
   side-effect free; a bookmark or link lands on a Lem confirm page at `app.lem.gg` (§4).
3. **Refresh (Q2).** A **tab session**: `__Host-lem_tab` on the shell's host, `HttpOnly`,
   `SameSite=Strict`, a child of the dashboard session, for that one resource. It lets the shell
   create connections and hold its own signaling socket; it dies with its parent session, its share
   or its user, in seconds (§5).
4. **Navigations from other sites (Q3).** A path reaches the app only from the user's own
   navigation (`Sec-Fetch-Site: none` or `same-origin`). Anything else gets Lem's "Open this page?"
   interstitial before any request reaches the app; `POST` never (§6).
5. **The Lem bar (Q4).** Drawn by the shell on another origin: app script cannot read, rewrite,
   remove or navigate it. Residuals listed plainly (§7).
6. **Storage and sign-out (Q5).** Tab and Workspace are separately signed in to the app. An open
   tab clears the app's tab storage on sign-out; a closed one is cleared at its next load, before
   the app loads (§8).
7. **Terminals (Q6).** The shell frames `/__bb/term` on the same origin. No URL ever becomes input;
   clipboard stays write-only; the copy decision comes from `D`, its question is asked in the bar
   (§9).
8. **Unchanged (Q7).** Workspace frames, the app-sharing gate, direct only, relay metering, audit
   (plus two new events), the admin dashboard (§10).
9. **Same-site deployments (Q8):** off (§11). **Engine (Q9):** no change, no control version; Lem
   Engine works as it does today, whatever its version (§12).
10. **Publishing stays postponed.** The shell reuses ADR-0011 §6.2's page design (Lem at top level,
    the app framed, the code in the fragment, `__Host-` session cookie) on `lemhost.app` label hosts
    only. It serves nobody without a Lem session and access to that resource, adds nothing to
    `lemhosted.app`, no visitor permit, no public route, no edge, and ADR-0011's build order
    (ADR-0011 §20) is unchanged.

## 3. Where the tab lives (Q4's arrangement)

```
App, in its own tab
tab https://r<core>.lemhost.app/                  T   tab shell: bar, tab session, signaling, permits,
│                                                     HP check (D's role); Lem code only
└─ iframe https://a<core>.lemhost.app/__bb/start  A   connection frame, unchanged
   └─ iframe https://a<core>.lemhost.app/<path>   A   content frame, unchanged; worker and jar

Terminal, in its own tab
tab https://r<core>.lemhost.app/                  T = R_t   tab shell
└─ iframe https://r<core>.lemhost.app/__bb/term   R_t       terminal frame, unchanged
```

`core` is the one of ADR-0003 §3, the viewing user's: a guest's tab is on the guest's labels.

### 3.1 Two shapes compared

| | **(A)** shell at `a<core>`, app in a same-origin frame (ADR-0011 §6.2) | **(B)** shell at `r<core>`, app at `a<core>` framed (chosen) |
|---|---|---|
| App storage | First-party | First-party while `a` and `r` are same-site [to measure, M-1] |
| App script vs the bar | Same origin: rewrites the bar, reads the permit, uses the tab session, navigates or replaces the tab | Cross-origin: none of these; the frame's `sandbox` is set in the shell's DOM, which app script cannot reach |
| ADR-0003 §6.1 on `a` hosts | Must change: `a` hosts serve the shell at top level | Unchanged: `a` hosts still refuse top level; O-08 stays as it is |
| Code | A second app layout | `D`'s own layout, driven by a second parent |
| PSL listing of `lemhost.app` (ADR-0013 Q4) | Unaffected | **Breaks it**: `a` and `r` become cross-site, the app's storage is partitioned again |

**Decision: (B).** It keeps every frame rule, keeps app script out of the shell, and reuses the
topology `D` already drives. Its cost is the dependency on `a<core>` and `r<core>` being same-site:
a listing of `lemhost.app` would undo the motive. That makes ADR-0013's open Q4 a trade-off, put to
the owner in §20 Q2.

### 3.2 What changes in the runtime

- **One more parent.** A resource frame (connection frame, terminal frame, `clear` page) accepts
  its parent at `D`'s origin, as today, **or** at `https://r<own core>.<suffix>`, its own core with
  the `r` prefix, computed from its own host, never from a message. Still only from
  `window.parent`, only when the parent is the top window, still with the `init` recomputation.
- **`init.path?`** (apps only): the content frame's first path, which the shell sends only under §6.
  ADR-0003 §5's path rules (starts with `/`, not `//`, no CR, LF or whitespace), at most 2 KiB. Absent:
  `/`. A terminal's `init` has no `path` (the schema refuses it).
- **`frame-ancestors`** on `/__bb/start`, `/__bb/clear` and the worker-built app documents add
  `https://r<core>.<suffix>`, the CP's or the worker's own host with the prefix swapped; on
  `/__bb/term` they add `'self'`. Nothing else may frame them.
- **`r` hosts** serve, besides `/__bb/term` and its files [V `serve.go:267-269`, `:313-320`]: the
  shell for a top-level document on any path outside `/__bb/`, `/__bitbang__/` and `/__lem/`, and at
  `/__lem/tab/start`; the shell's assets and the tab API under `/__lem/tab/`. `a` hosts serve none of
  it (`not_found`).

### 3.3 The shell document

- Built from the dashboard's code as a second entry (`tab.html`), its assets served on `r` hosts
  under `/__lem/tab/`: it reuses the dashboard's connection driver (permit, signaling, HP check,
  reconnect cap, relay fallback), frame host and program-copy logic, with its API pointed at the tab
  session; no second copy of that code. Tailwind and the UI kit, as the dashboard.
- Headers: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';
  img-src 'self' data:; connect-src 'self' wss://<own host>; frame-src <the a host, exactly> (apps)
  or 'self' (terminals); worker-src 'none'; manifest-src 'self'; base-uri 'none'; form-action 'none';
  frame-ancestors 'none'`; `Cross-Origin-Opener-Policy: same-origin`;
  `Cross-Origin-Resource-Policy: same-origin`; `Permissions-Policy` as `D`'s
  [V `serve.go:371-379`] plus `clipboard-read=()`; `Referrer-Policy: no-referrer`;
  `Origin-Agent-Cluster: ?1`; `Cache-Control: no-store`; `X-Robots-Tag: noindex`.
- A request without `Sec-Fetch-Dest` gets the refusal page (the browser floor:
  [V `server.go:617-623`]).

## 4. Opening a tab: the first credential (Q1)

### 4.1 From the Workspace

1. "Open in its own tab" (§13) opens a blank window synchronously in the click, so no popup
   blocker interferes.
2. `D` sends `POST /v1/tabs` `{user_id, machine_id, resource, share_id?, copy?}`: a cookie route,
   so `Sec-Fetch-Site`, exact `Origin`, live session and `Lem-User` apply as to every other.
   `copy` (terminals only) is `D`'s stored program-copy mode for that machine (§9).
3. The CP authorises exactly as for `POST /v1/connections`: the machine's owner, or the grantee of
   an active, unexpired share of that resource (an app share only where `app_sharing` is on).
   Anything else is the uniform `not_found`.
4. It mints a **code**: 32 random bytes, kept hashed in memory, bound to (session `sid`, user,
   machine, resource, share, the label host), valid **60 s**, single use. It answers
   `201 {url}`, with `url = https://r<core>.<suffix>[:port]/__lem/tab/start#<code>`, built by the CP
   from those IDs alone.
5. `D` sets the blank window's location to `url`. The shell's COOP severs the opener on arrival.

### 4.2 The exchange

1. The shell at `/__lem/tab/start` reads the fragment, removes it at once
   (`history.replaceState(null, '', '/')`), and only then sends
   `POST /__lem/tab/session {code}` to its own host.
2. The CP requires: `Host` the code's label host; `Origin` exactly that host's origin;
   `Sec-Fetch-Site: same-origin`; the code known, unexpired, unused; its session still live, its user
   active, the access still valid. Any failure is the uniform `not_found`.
3. It marks the code spent (kept until it would have expired, to recognise a replay), creates the
   tab session (§5) and sets `__Host-lem_tab`.
4. **Replay.** A code presented a second time is refused, **and** the tab session the first
   exchange made is ended. The legitimate shell, finding its code used, says "This link was already
   used" and offers to open the tab again.

### 4.3 Bookmarks, typed addresses, the Home Screen

- A top-level load of an `r` host with a live tab session opens the resource (paths: §6).
- Without one, the shell keeps the requested path and its provenance (§6) in its own
  `sessionStorage` and navigates the tab to `https://app.lem.gg/tab/<label>`, where `<label>` is
  exactly `r[a-z2-7]{20}`.
- `/tab/<label>` is a dashboard page, a `GET` with no side effect. Signed out: the normal sign-in,
  with `return_to=/tab/<label>` (a safe local path, [V `internal/cp/auth/returnto.go:24-33`]).
  Signed in: `D` looks the label up among the user's own resources and active shares, computing
  labels as it does for frames; no match is "Not found". Otherwise it shows Lem's confirm page:
  "Open *grafana* on *nas* in its own tab?", **Open** (then §4.1 steps 2-5 in this window) and
  **Cancel**.
- Back on the shell, the kept path is applied under §6; a lost `sessionStorage` [to measure, M-10]
  means the front page.

### 4.4 Why this shape

- **No `GET` mints.** The CP's rule that `GET` routes have no side effect beyond starting a sign-in
  [V `internal/cp/server/server.go:30`] holds; a foreign site can at most show the user Lem's confirm page.
- **No open redirect.** The caller names a resource by IDs (or a 21-character label `D` resolves);
  the CP builds scheme, host, port and path. There is no return URL to choose.
- **Fragment, not query.** A fragment reaches no server, log or `Referer`, the leaks ADR-0011 §6.4
  names. The shell sends `Referrer-Policy: no-referrer` and removes it before any other request.
- **Credentials only at `app.lem.gg`.** The shell never shows a sign-in or re-authentication form;
  its signed-out state is a link to `app.lem.gg` (ADR-0007; ADR-0003 §7).

## 5. The tab session (Q2)

### 5.1 What it is

- Cookie `__Host-lem_tab`: 32 random bytes; `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no
  `Domain`, so host-only on that `r` host; `Max-Age` up to the parent session's absolute expiry, so
  it survives a browser restart [to measure, M-5].
- Row `tab_sessions` (migration 17): hash, parent `sid`, user, machine, resource, share, host, the
  terminal's copy mode, created, last used, ended. The CP reads it only on its own host.
- **Bounded by its parent:** valid only while the parent session is live (idle and absolute
  expiry), its user active and, for a guest, its share active and unexpired. Checked at every tab
  API call and every lease extension. Using the tab touches the parent session as a dashboard
  request does (§20 Q9).

**Why not a re-bounce.** A connection's permit is single use, and its lease is extended by the CP,
not the browser; what a tab open for hours needs is a credential for a **new** connection (a network
change, a host close, a CP restart) and for its own signaling socket. A re-bounce would navigate the
tab away from the app for each. Safari sends no third-party cookie to make it silent.

### 5.2 The tab API (on `r` hosts, Lem code only)

| Route | Does | Requires |
|---|---|---|
| `POST /__lem/tab/session` | The exchange (§4.2) | The code |
| `GET /__lem/tab/me` | What `D` would put in `init` (IDs; an app's `upstream`; a terminal's `scroll`), the bar's names (resource, machine alias, owner's name for a share), role, `held`, the copy mode; or the ended state | Tab session |
| `POST /__lem/tab/connections` | `connection.create` for the session's one resource: the body is `{fp_b, transport}`, the rest comes from the tab session; the same CP code path and checks as `POST /v1/connections` | Tab session, exact `Origin` |
| `GET /__lem/tab/signaling` | A signaling socket carrying the signaling channel's connection messages and heartbeat, for connections made under this tab session only | Tab session, exact `Origin` |

- **Every route** refuses `Sec-Fetch-Site` other than `same-origin`, a missing or different
  `Origin` on non-`GET` and upgrades, and any host but the session's. App script at `a<core>` is
  same-site with the shell, so a request it makes carries the `Strict` cookie; it is refused on
  `Origin` (`https://a<core>…`) and `Sec-Fetch-Site: same-site`. Per-user and per-address rate
  limits as the dashboard's routes.
- **nginx** passes `Cookie` for `/__lem/tab/` on label hosts only, and keeps stripping it everywhere
  else [V `lem.conf.template:203`]. The CP reads only `__Host-lem_tab` there.
- **Leases.** ADR-0002 §10's conditions, read for a tab connection: its user active, its **tab
  session and parent session** valid, and **the tab signaling socket that opened it** connected. A
  closed tab therefore ends its connections within 300 s, as a closed dashboard tab does.

### 5.3 What ends it

| Event | What happens | Bound |
|---|---|---|
| Sign out, sign out everywhere | Parent revoked; its tab sessions end; `permit_ids` of the session's connections, tab connections included (ADR-0002 §10); tab sockets closed 4001 | Seconds |
| Session idle or absolute expiry | As sign-out | Seconds once the CP notices; leases ≤ 300 s |
| Stop sharing, leave, block, takedown | `policy.revoke{grants}` closes every lease under the grant (ADR-0013 §9.2); the tab session for that share serves only the ended state | Seconds |
| Share expiry | Engine timer | At `not_after` |
| User disabled (admin) | Session refused; `permit_ids` of all the user's connections | Seconds |
| Machine removed, resource deleted | As today; the tab session serves the ended state | Seconds |
| Code replayed | That tab session ended (§4.2) | Seconds |
| App sharing turned off (configuration) | No new guest app permit, as ADR-0013 §7.1 | Next connection |
| CP cannot reach the engine | No `lease.extend` | ≤ 300 s |

The engine stays the enforcer: a tab connection is a permit and a session as any other, admitted at
every SYN (ADR-0013 §6.1).

## 6. Navigations into a tab (Q3)

**Today** no outside site can make the browser load an app path with the app's cookies (ADR-0003
§6.1). **Rule, kept:** no request from another site, or from another app, reaches the app with the
jar's cookies unless the user chose it in Lem's chrome.

- The CP stamps the shell document (served `no-store`) with the navigation's provenance:
  **own** for `Sec-Fetch-Site: none` (typed, bookmark, Home Screen, history) or `same-origin` (the
  shell's own reload); **foreign** for `cross-site`, `same-site` (another label: another app's
  popup) or none. [to measure, M-8]
- **Own:** the shell sends the path in `init.path`.
- **Foreign, a path other than `/`:** before anything connects, the shell shows Lem's interstitial,
  "A link from another site wants to open this page of *grafana*: `/path`" (the path as text,
  shortened), **Open this page** and **Go to the front page**. The app is not framed, no connection
  is made and no request reaches the app until a click. The interstitial is on the shell's origin,
  which nothing frames (`frame-ancestors 'none'`).
- **Foreign, `/`:** the front page, as the Workspace opens it.
- **`POST`, any other method:** refused by the CP on `r` hosts (`GET`/`HEAD` only, but for the tab
  API), as today [V `serve.go:252-255`].
- **The landing** from §4 is always `/__lem/tab/start`, a fixed path, then `/`; its own provenance is
  foreign (it comes from `app.lem.gg`), so only a path kept under "own" before a bounce is applied.
- **Terminals** ignore path, query and fragment entirely (§9).

Why an interstitial and not always the front page: the owner's own links (a media item sent from
his phone) keep working with one click, and a `GET` with the user's app cookies never leaves
without that click.

## 7. The Lem bar and what app script can do (Q4)

### 7.1 The bar

- One line, 32 px, above the frame, drawn by the shell: Lem's mark; the resource's name; the
  machine ("nas", or "Alice's nas" for a share); for a share, the fixed **Someone else's app** /
  **Someone else's terminal** mark and the role (**Can use**, **Can type**, **View only**), as the
  Workspace's guest line [V `web/dashboard/src/components/sharing/Presence.tsx:593-609`]; the
  connection's state and **Reconnect**; **Workspace**, a link that opens `app.lem.gg/workspace` in
  a new tab.
- Names come from the CP (`/__lem/tab/me`) and are set as text, never markup, never from the frame;
  the document title is "*grafana* · *nas*". This is what replaces the chrome `D` draws around a
  frame today (ADR-0003 §5).
- Paused, ended and signed-out states say what the Workspace says (ADR-0013 §11).

### 7.2 What app script can do, and what it gains

| Attempt | In (B) | Bound |
|---|---|---|
| Read or rewrite the bar, the shell's DOM or memory | SecurityError: another origin | Same-origin policy |
| Read the permit, host key, tab session, code | Not reachable: they live in the shell; the cookie is `HttpOnly` | — |
| Use the tab API or socket from `a<core>` | Refused: `Origin`, `Sec-Fetch-Site: same-site` (§5.2) | CP checks |
| Navigate the tab (`top.location`) | Refused: no `allow-top-navigation` (ADR-0003 §4), and the sandbox attribute is in the shell's DOM | Sandbox |
| Traverse the tab's history (`history.back()` past its own entries) | [to measure, M-4] | Sandbox; at worst the tab goes back to Lem's confirm page |
| `window.open('')`: a top-level `about:blank` realm on `a<core>` (ADR-0003 §7) | With the shell's COOP the popup should get no opener [to measure, M-3]; it lands in the same first-party partition as the tab's app | Only that app's own data, as today |
| Navigate the shell through a popup's `opener.top` | Blocked if M-3 holds; else a tabnab of the Lem tab, which then shows the attacker's address | COOP |
| Draw a fake bar or a fake Lem sign-in inside its area | Possible, as today in the Workspace | The real bar stays above; Lem never asks for credentials outside `app.lem.gg` and the IdP; the address bar shows `r…lemhost.app` |
| Go full screen and hide the bar | Possible (`allow="fullscreen"`) | The browser's own exit notice |
| Spectre-class reads of the shell | Possible where `a` and `r`, same-site, share a process; `Origin-Agent-Cluster: ?1` asks for separation [to measure, M-9] | What it reads is for its own resource |

**The shared app's owner against the guest.** Everything above, plus what ADR-0013 §7.1 already
records. New at top level: its content is same-site with the guest's own tabs, so `Domain=lemhost.app`
cookies can evict the guest's other `__Host-lem_tab` cookies (they re-open from the Workspace: a
nuisance, not access). It gains no Lem authority: `lemhost.app` holds no dashboard session.

**A sandboxed different-origin bar inside an (A) shell** was considered: app script owns the top
document there and can remove or cover the bar's frame. Not worth building.

**Residual, plainly:** app content in a tab can still do what ADR-0003 §7 lists for a frame (drive
and relay its own connection while the tab is open, plus the 300 s lease); phish inside its area;
cover the bar in full screen; read the shell's memory through a side channel where processes are
shared; evict the user's other tab cookies on `lemhost.app`.

## 8. Storage and sign-out (Q5)

- **Two sign-ins.** The tab's app storage is the first-party partition of `a<core>`; the
  Workspace's is `a<core>` under `lem.gg`, a different partition in every engine. The app sees two
  browsers: one sign-in in the Workspace, one in the tab, each with its own worker and jar. The menu
  says so (§13).
- **Session cookies** of the app still end when the browser's session does: the worker's sweep is
  unchanged [V `label-sw.js:731-740`]. The motive is `localStorage`, IndexedDB and persistent
  cookies.
- **Sign-out, tab open:** the tab's signaling socket closes 4001. The shell removes the app frame,
  frames `a<core>/__bb/clear` (same-site, so it reaches the tab's partition), waits for `cleared`,
  then shows "Signed out of Lem" with **Sign in**.
- **Sign-out, tab closed:** cleared at its next load. The CP keeps an ended tab session's row, with
  why it ended, until its cookie's `Max-Age` would have run out; `/__lem/tab/me` then answers `401`
  saying `signed_out` when its parent session was signed out (or revoked: sign out everywhere, a
  disabled user). The shell then clears `a<core>` first, before any bounce or frame. A tab session
  that merely expired with its parent keeps the app's data, as the Workspace's frames keep theirs
  when a session expires.
- **No top-level hop at sign-out** through every tab's origin: it is one navigation per origin,
  fails half-way on a closed lid, and reaches only the tabs this sign-in opened, not those of
  earlier ones (§20 Q4).
- **A share that ends** clears the guest's tab origin as the Workspace does (ADR-0013 §7.1), when the
  tab learns the end.
- **On a shared computer:** after Lem sign-out, apps opened in their own tab but closed keep their
  data, the app's own sign-in included, in that browser profile until the tab's address is opened
  again there. Nobody reaches the app through Lem without signing in (no tab session; `a` hosts
  refuse top level), but the profile's data is readable with the browser's developer tools or from
  disk, as any website's. The sign-out page says: "Apps you opened in their own tab keep their data
  in this browser until you open them here again."

## 9. Terminals in their own tab (Q6)

- **Layout:** the shell at `r<core>` frames `/__bb/term` on the same origin; `term.js` is unchanged
  but for accepting its parent there (§3.2). Both are Lem code; a compromised terminal frame
  (ADR-0003 §7) gains that one terminal's tab session, no more than its own connection.
- **No URL is input.** The shell never passes path, query or fragment to the terminal; its `init`
  has the fixed fields only, and the schema refuses `path` on a terminal's `init`. The only fragment
  read is the code at `/__lem/tab/start`, which goes to the exchange and nowhere else.
- **Program copy.** The mode comes from `D`'s storage, set in `D`'s chrome only, carried in
  `POST /v1/tabs` (exact `Origin`) into the tab session, and returned by `/__lem/tab/me`; no URL,
  query or fragment can set it. **Off**: the SYN declines copies, no question. **Ask first**: the
  question is asked in the bar, with ADR-0003 §7's rules (the 800 ms arming, presses that began on
  the button, focus and the 3 s input window); **Allow** and **Not now** hold for that tab's page
  only, and nothing is stored on `r<core>`. **Allowed**: as in the Workspace. A change on the
  machine's page reaches tabs opened after it (§20 Q6).
- **Clipboard stays write-only:** `Permissions-Policy: clipboard-read=()` on the shell; the frame's
  `allow` stays `clipboard-write` [V `web/dashboard/src/runtime/frame-host.ts:31-38`]; no
  `navigator.clipboard.read`/`readText`, no `execCommand('paste')` in the shell (checked at build);
  an OSC 52 query is never answered (`term.js`, unchanged).
- **Roles in the bar:** View only, Can type, as §7.1. A view-only tab opens its stream as a view
  (`connection.create.response.mode`), as the Workspace does.
- **Mobile.** The key bar stays inside the terminal frame [V `internal/control/web/keybar.js:509-556`].
  The shell does for iOS what `D` does: `interactive-widget=resizes-content` and the visual
  viewport fit [V `web/dashboard/src/lib/viewport.ts:36`]. Measured by hand (M-6).

## 10. What does not change (Q7)

- **Workspace frames:** every rule of ADR-0003 and ADR-0013; the extra parent of §3.2 is accepted
  only from `r<own core>` at top level, which serves only Lem code.
- **`a` hosts** still refuse a top-level document (§6.1, O-08).
- **App sharing's gate** (ADR-0013 §7.1): a guest app tab needs `app_sharing` and a version-4
  engine, as a guest app connection does.
- **Limits:** a guest's tab connection counts in his 2 connections per app, the share's 8 and the
  engine's guest caps (ADR-0013 §8). **Direct only** and **relay metering** follow the connection
  create path, unchanged: the guest's own allowance for a guest.
- **Audit** (§14), **presence** (a tab connection is a connection), **revocation** (§5.3).
- **The admin dashboard** is not touched; its audit view lists the new types as any other.

## 11. Deployments whose frames are same-site with the dashboard (Q8)

**Off.** The CP offers own tabs only where the frames are cross-site with the dashboard, the site
check app sharing uses (ADR-0013 §7.1): otherwise `POST /v1/tabs` and `/__lem/tab/*` are
`not_found`, `r` hosts keep the refusal page at top level, and `me.response` has no `own_tab`.

- **No gain there:** same-site frames already use the first-party partition (top-level equals
  embedded, ADR-0003 §8.1), so the Safari motive does not arise.
- **Most risk there:** §6.1's rule "matters most" in that layout, and the shell would sit same-site
  with the dashboard's session.
- **One layout fewer** to test. Terminal sharing and the Workspace are unaffected.

## 12. Wire, engine and versions (Q9)

- **Engine: none.** A tab connection is a permit minted by the same code for the same principal,
  `sid` included; the engine sees what it sees today. No new claim: the presentation is the CP's
  business (lease conditions, audit), not the engine's. Every engine the CP accepts serves its
  owner's tabs; guest app tabs need control version 4 (Lem Engine 0.1.9), as guest app connections
  do.
- **Control channel:** no change, no version.
- **Browser ↔ CP** (`docs/protocol/messages.md`, with the code): `tab.create.request` and
  `tab.create.response` on `cp_origin`; `tab.session.request`, `tab.response`,
  `tab.connection.create.request` on label hosts; the tab signaling socket uses the signaling
  channel's connection messages and heartbeat; `me.response` gains `own_tab?: true`.
- **Frame channel:** `init.path?` (apps); the parent-origin rule of §3.2.
- **Store:** migration 17, `tab_sessions` (§5.1). Codes live in memory: a CP restart forgets them,
  which costs a click.
- **Dashboards:** one build with the CP, as today; a stale shell reloads on the frame's `ready`
  build check, as `D` does.

## 13. Interface

Vocabulary: "app", "terminal", "Workspace", "Lem Engine". `lemhost.app` is never shown by Lem.

- **Where.** "Open in its own tab" on a Workspace tab's menu, for the owner and for a guest (today a
  guest's tab gets none of the owner's items, Rename, Details or Share
  [V `web/dashboard/src/components/workspace/Panes.tsx:161-163`]: this one is added for both), and
  on the resource's Details. Its description: "Opens without the Workspace. You sign in to the app once
  more there."
- **Safari, once per app:** a line over the app's pane in the Workspace: "Safari forgets sign-ins
  inside the Workspace. Open *grafana* in its own tab to stay signed in." **Open in its own tab** ·
  **Dismiss**. Kept in `D`'s `localStorage`, removed at sign-out. Shown on WebKit only; detection is
  display only.
- **Confirm page** (§4.3) and **interstitial** (§6), in the words given there.
- **Sign-out page:** the line of §8.
- **Not available:** an engine too old for a guest app tab is the uniform not found, as in the
  Workspace; a same-site deployment shows no menu item.

## 14. Audit

The existing permit audit records only refusals [V `internal/cp/audit/audit.go:66-67`]; a guest's
connection is `share.connected` (ADR-0013 §9.3). New, in the closed set:

- `tab.opened`: one per exchange; actor, session, machine, resource, grant (for a share), network.
- `tab.code_reused`: a replayed code (§4.2); actor, session, resource, network.

No path, code, query or app content is ever recorded. Tab endings follow `session.revoked` and the
`share.*` events.

## 15. Threats

| Actor | Target | Control | Residual |
|---|---|---|---|
| Another site | Mint a tab, choose its target | No `GET` mints; exact `Origin`, `Sec-Fetch-Site`, `Lem-User` on `POST /v1/tabs`; URL built by the CP (§4) | Lem's confirm page shown unprompted |
| Another site | An app path with the user's cookies | Provenance stamp and interstitial; `POST` refused (§6) | The user clicks **Open this page** on a hostile link |
| Network, logs, `Referer` | The code | Fragment, removed before any request; `no-referrer`; 60 s, single use, host-bound | A code read from history sync or an extension before the shell's own exchange gives that one resource's tab until the replay ends it |
| App content (own app compromised, or a shared app's owner) | The bar, permit, tab session, signaling | Another origin; sandbox in the shell's DOM; tab API `Origin` and `Sec-Fetch-Site` (§5.2, §7) | Side-channel reads where processes are shared; fake UI inside its area; full screen |
| App content | Navigate or tabnab the Lem tab | No `allow-top-navigation`; COOP | History traversal and popup `opener` [to measure, M-3, M-4] |
| App content | Phish a Lem sign-in | Sign-in only at `app.lem.gg` and the IdP; the shell has no form; the address bar shows the label host | A user who signs in to a fake form anyway |
| App content (any, on `lemhost.app`) | The user's other tabs | `__Host-` cookies cannot be shadowed | Eviction by cookie flooding: re-open; `lemhost.app`'s reputation if an app phishes in a tab |
| App content | Persist after sign-out | Open tab clears on 4001; closed tab clears at next load (§8) | Closed tabs' data on a shared computer until reopened |
| Hostile terminal output | Type, read the clipboard | No URL input; write-only clipboard; copy rules of ADR-0003 §7; question in the bar (§9) | As ADR-0003 §7 (pastejack) |
| A link | Set program copy or type a command | Mode only from `D`'s `POST`; no URL member reaches `term.js` | — |
| Ex-guest | Keep using a tab | Tab session checks the share at every call; `policy.revoke{grants}`; engine expiry (§5.3) | What he already downloaded |
| Thief of `__Host-lem_tab` | The resource | `HttpOnly`, host-only, bound to the parent session; ends with it | Until the parent session ends, for that one resource (as a stolen session cookie, narrower) |
| CP database only | Grant a tab | A `tab_sessions` row gives no more than the live session row it can already write (ADR-0013 §6.4); the engine checks every permit and grant | As ADR-0013 §6.4 |
| Compromised CP | Everything | — | As ADR-0002 §12: no new power |

## 16. Tests

Each `SECURE:` (Go) or `[secure]` (Playwright, vitest) test plants the attack and fails with its
control removed. Lanes as ADR-0013 §13; `runtime-e2e` is `scripts/runtime-e2e.sh`.

| ID | Attack, expected result | Control | Where, lane |
|---|---|---|---|
| OT-01 | `GET /tab/<label>` from `evil.test`, typed, and after sign-in → confirm page, no code minted; `POST /v1/tabs` without `Origin`, with a foreign one, `Sec-Fetch-Site: cross-site`/`same-site`, another `Lem-User`, another user's resource, an ended share, an app share without `app_sharing` → refused, no code | §4.1, §4.4 | `internal/cp` unit; probe |
| OT-02 | `POST /v1/tabs` with any URL, host, path or unknown member → `bad_request`; the answer's URL is always `https://r<core of that resource>…/__lem/tab/start#…` | §4.4 | `internal/cp` unit |
| OT-03 | Code used twice (second refused, first tab session ended), after 61 s, at another label host, with `Origin` of `a<core>`, after the parent signed out → `not_found` | §4.2 | `internal/cp` unit, fake clock |
| OT-04 | `[secure]` after landing: no fragment in `location`; the upstream's requests, `document.referrer` in the content frame and every request but the exchange carry no code | §4.2, §4.4 | `own-tab.spec.ts`, three browser lanes |
| OT-05 | Cookie attributes exactly §5.1; tab API without cookie, with another host's, from `a<core>` (same-site `Origin`), `Sec-Fetch-Site` absent/`same-site`/`cross-site`, on an `a` host → refused | §5.2 | `internal/cp` unit; probe |
| OT-06 | `[secure]` hostile app in its own tab: `top.document`, the tab API with credentials, the tab socket, `top.location`, `history.back()`, `window.open('')` then `opener.top.location`, forged `init`/`copy` posted to the shell → each fails; the bar's text and box unchanged | §7 | `hostile.spec.ts` in a tab, three lanes |
| OT-07 | `[secure]` `evil.test` link and `window.open` to `r<core>/x?y`, another app's popup (same-site), no Fetch Metadata → interstitial, the upstream records nothing until **Open this page**; **Go to the front page** → `/`; cross-site `POST` → refused, nothing recorded; a typed `/x` → `/x` | §6 | `own-tab.spec.ts` |
| OT-08 | `[secure]` terminal tab opened with `?c=ls%0a`, `#ls%0a`, path `/ls%0a` → the engine's terminal receives no byte until a key; a terminal `init` with `path` → refused by the schema | §9 | runtime-e2e; `lem-wire` vectors |
| OT-09 | `[secure]` shell's `Permissions-Policy` has `clipboard-read=()`; `navigator.clipboard.readText()` rejects in shell and frame; the shell bundle contains no `clipboard.read`, `readText`, `execCommand('paste')`; an OSC 52 query is not answered | §9 | runtime-e2e; dashboard check |
| OT-10 | `[secure]` copy mode Off → no copy, no question; Ask → question in the bar, a click before arming does nothing, Allow holds for the page only; `?copy=allow`, a fragment, a frame's `copy_ask` storm → nothing granted | §9 | runtime-e2e `copy.spec.ts` in a tab |
| OT-11 | `[secure]` a resource or owner named `<img src=x onerror=…>` → shown as text in the bar and title; a guest tab shows the mark and role | §7.1 | `own-tab.spec.ts`; vitest |
| OT-12 | Sign out in `D` with a tab open → its connection closed ≤ 5 s, socket 4001, app canaries cleared, signed-out state; stop sharing with a guest's tab open → closed ≤ 5 s, ended text; parent expired (clock) and user disabled → refused at the next call | §5.3, §8 | probe; `own-tab.spec.ts` |
| OT-13 | `[secure]` canaries set in the tab are not visible in the Workspace frame and back; a browser restart keeps the tab's `localStorage`, IndexedDB and jar on every engine; sign out with the tab closed, then load it → cleared before the app frame loads, the upstream sees nothing first | §8, M-1 | `frame-site.spec.ts`, own-tab profile |
| OT-14 | Samesite lane: no `own_tab` in `me`; `POST /v1/tabs` and `/__lem/tab/*` → `not_found`; `r` host top level → refusal page | §11 | probe (samesite); `internal/cp` unit |
| OT-15 | A frame given `init` by a top-level `r` host of another core, by `a<own core>`, by a parent that is not top → inert; existing O-01 to O-21, SA-10, SA-11 green | §3.2, §10 | `hostile-app.spec.ts`; `node --test` |
| OT-16 | `[secure]` `a<core>/__bb/start` framed by `r<other core>` or `evil.test`, `/__bb/term` framed by `a<core>`, the shell framed by anyone → refused | §3.2 | `hostile.spec.ts` |
| OT-17 | A guest's third connection (Workspace, two tabs) → `limit_reached`; a guest's tab relays on his allowance; direct only honoured in a tab | §10 | probe |
| OT-18 | `tab.opened` once per exchange, `tab.code_reused` on a replay; no row holds a path or a code | §14 | `internal/cp` unit |
| OT-19 | `Cookie` reaches the CP on `r` hosts' `/__lem/tab/` only; stripped on every other label path | §5.2 | `scripts/bundle-test.sh` plant |
| OT-20 | Closing the tab ends its connections ≤ 300 s; a tab socket cannot extend or receive messages for a connection made by `D` or another tab | §5.2 | probe |

## 17. Build sequence

| Step | What | After | Engine release | Security-relevant, independent review |
|---|---|---|---|---|
| 0 | **Measurements** M-1 to M-10 below, in a harness-only page in an own-tab profile of `frame-site.spec.ts` on Chromium, Firefox, WebKit; Safari (macOS) and iOS by hand (owner and operations) | — | No | — (measurement) |
| 1 | **Wire contract:** §12's messages, `init.path`, the parent rule; vectors | 0 | No | With 2 and 3 |
| 2 | **Control plane:** `POST /v1/tabs`, codes, migration 17, the tab API on `r` hosts, the shell document and headers, provenance stamp, lease conditions, revocation, audit, site check, nginx location; behind a deployment switch, off | 1 | No | **Yes**: every route, with a hostile app and a grantee account |
| 3 | **Runtime:** the extra parent in `lem-frame.js` and `clear.js`, `init.path` in `app-frame.js`, `frame-ancestors` in the CP and the worker | 1 | No | **Yes**: frame admission |
| 4 | **Shell:** the dashboard's second entry: bar, connection driver on the tab API, confirm and interstitial, copy question, iOS viewport, sign-out clearing | 2, 3 | No | **Yes**: copy, input, clipboard, names |
| 5 | **Dashboard:** menu item, `/tab/<label>`, Safari line, sign-out page line | 2 | No | Copy review |
| 6 | **End to end:** §16 on every lane; then the switch on in production and removed | 2-5 | No | **Yes**: each test fails without its control |

If M-1 fails on a supported engine (the app frame under `r<core>` is partitioned), (B) gives no
motive there: stop and put (A) to the owner with §7.2's table.

**Measurements (step 0):**

| # | What |
|---|---|
| M-1 | `a<core>` framed under a top-level `r<core>` of the same site uses the same storage as `a<core>` at top level (cookies, `localStorage`, IndexedDB, Cache, worker registration), not the Workspace's; it survives a browser restart, WebKit's `localStorage` included |
| M-2 | The worker registers and controls there, in private and strict modes too (B-4, B-8 in this layout), Brave included |
| M-3 | With COOP `same-origin` on the shell, a popup opened by the cross-origin app frame has no opener |
| M-4 | A frame without `allow-top-navigation` cannot traverse the tab's own history entries, nor navigate it through a popup |
| M-5 | `__Host-lem_tab` set from a fetch response lasts its `Max-Age` in Safari; the 7-day cap on script-writable storage of a site used only through tabs |
| M-6 | iOS: the key bar, the keyboard and the visual viewport at top level; Add to Home Screen, whose web app has storage of its own: whether the bounce to `app.lem.gg` returns into it. If not, the manifest stays `display: browser` |
| M-7 | `replaceState` before any request keeps the code out of the session history entry on every engine |
| M-8 | `Sec-Fetch-Site` on the shell document: `none` typed, bookmarked and from the Home Screen; `cross-site` from `app.lem.gg`; `same-site` from another label; reload after each |
| M-9 | Whether `Origin-Agent-Cluster: ?1` gives the shell and the app frame separate processes (informational) |
| M-10 | The shell's `sessionStorage` survives the round trip through `app.lem.gg` in one tab, with COOP on both pages |

## 18. Non-goals

Public access or any visitor (ADR-0011, postponed); top-level app documents (frame-busting,
OAuth to the app, COOP+COEP: still ADR-0003 §12's LATER "isolated top-level tab"); mirroring the
app's path into the address bar (§20 Q5); a native app or browser extension; syncing program-copy
decisions between tabs; a tab for a resource the user cannot open in the Workspace; own tabs on
same-site deployments.

## 19. Alternatives rejected

| Alternative | Why not |
|---|---|
| Serve the owner's own frames same-site again (`*.u.lem.gg`), so Safari keeps their storage | Ruled out by the owner: the same-site position against the dashboard (session cookie on app requests, cookie eviction, process sharing) is not worth it |
| Move an app to the cross-site domain only once it is shared | One-way, signs every browser out of that app once, reloads its open tabs, and a larger build than this |
| Shape (A), the shell at `a<core>` (ADR-0011 §6.2 as is) | App script owns the shell: rewrites the bar, reads the permit, uses the tab session, navigates the tab; `a` hosts lose §6.1 (§3.1) |
| A bounce `GET` that mints, trusting `Referer` from the label | `GET` with a side effect; `Referer` can be stripped; app script on the label can forge that provenance |
| Code in the query, or a form `POST` to the label host | Query: logs, `Referer`, history. Form: needs `D`'s `form-action` widened [V `serve.go:109-112`] and a cross-site `POST` accepted on label hosts |
| Re-bounce instead of a tab session | Navigates the app away for every new connection (§5.1) |
| Tab session in `localStorage` as a bearer token | Script-readable, and app script is same-site; the cookie is `HttpOnly` |
| A top-level clear hop through every tab origin at sign-out | §8 |
| A `presentation: tab` permit claim | The engine has no use for it; it would need an engine release |

## 20. Open questions for the owner

| # | Question | Recommended |
|---|---|---|
| Q1 | The tab's shell on the app's reserved `r<core>` label (B), not on `a<core>` (A)? | **Yes, (B)** (§3.1) |
| Q2 | ADR-0013 Q4: apply to list `lemhost.app` on the public suffix list? A listing makes `a` and `r` cross-site and undoes own tabs' storage | **Do not apply while own tabs depend on it.** If it is applied later, own tabs for apps move to (A) first, in a reviewed amendment |
| Q3 | Links from other sites to a path: interstitial, or always the front page? | **Interstitial** (§6) |
| Q4 | Clear closed tabs' app data at sign-out with a top-level hop, to keep ADR-0003 §9.4's promise exactly? | **No**: clear at the next load, and say so on the sign-out page (§8) |
| Q5 | Mirror the app's path into the tab's address bar, so a bookmark keeps the page? | **Not in this build**; later as a display-only frame message, with its own review |
| Q6 | Carry "Allowed" program copy into a tab, or ask in every new tab? | **Carry it**, with the bar showing the mode; a change on the machine's page reaches tabs opened after it |
| Q7 | Self-hosted, frames same-site with the dashboard: own tabs off? | **Off** (§11) |
| Q8 | The bar's **Workspace**: a new tab, or this tab? | **A new tab**: this one keeps the app |
| Q9 | Does using a tab keep the dashboard session from idling out? | **Yes**: it is the same person in the same browser; the 30-day absolute limit still holds |

## 21. Changes to earlier decisions

Each gets a one-line pointer where it lives now, and a dated amendment note when this ADR is
accepted.

| Where | Today | Becomes |
|---|---|---|
| ADR-0003 §5 "A frame does nothing at top level"; §6.1 | Label hosts refuse every top-level document | `a` hosts unchanged; `r` hosts serve the tab shell on deployments with own tabs (§3.2, §6) |
| ADR-0003 §4, §5 | A frame's only parent is `D` | `D`, or `r<own core>` at top level (§3.2); `init.path?` for apps |
| ADR-0003 §9.4 | Sign-out clears every recorded app origin | Plus open tabs clear on 4001; closed tabs at their next load (§8) |
| ADR-0003 §12 | `r<core of an app>` reserved for the runtime split | Also the app's tab shell (§3) |
| ADR-0002 §10 | Lease tied to the session and the signaling socket that opened the connection | For a tab connection: the tab session, its parent and the tab socket (§5.2) |
| ADR-0011 §6.2 | The bootstrap design for publications | Its page design reused for own tabs on label hosts; publishing unchanged and postponed |
| ADR-0013 Q4 | Apply for the listing now | Weighed against own tabs (§20 Q2) |
| `deploy/nginx` | `Cookie` stripped on every label path | Passed on `r` hosts' `/__lem/tab/` only (§5.2) |
