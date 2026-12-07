# ADR-0014: Resources in their own tab

- **Status:** Proposed 2026-12-07, **revision 2** (same day). It answers the review
  `adr-0014-own-tab-review.md` (2 S1, 12 S2, 13 S3); Appendix A has the disposition of every
  finding. Nothing is built.
- **Date:** 2026-12-07 · **Deciders:** project owner
- **Number:** ADR-0009 is the post-quantum draft (PR #169), ADR-0013 sharing apps; 0014 is the next
  free number.
- **Scope:** an app or a terminal, the user's own or shared with them, opened **in its own tab**: a
  top-level browser tab on the frame domain (hosted: `*.lemhost.app`), signed in, private to the
  people who may open the resource today. Nothing public: publishing (ADR-0011) stays postponed,
  and this ADR neither enables, depends on nor brings forward any part of it (§2 item 11).
- **Depends on:** ADR-0002 §4 (sessions), §9 (connect), §10 (lease and revocation); ADR-0003 §3
  (labels), §4 (topology, sandbox), §5 (messages), §6 (worker rules), §7 (residuals, program copy
  and its arming rules), §9.4 (sign-out); ADR-0007 (re-authentication only at `cp_origin`; §3.4's
  machine notices); ADR-0010 §2 items 5-6 (presence and consent), §6.4, §6.5; ADR-0011 §6.2-§6.4
  (the publication bootstrap, whose page design is reused); ADR-0013 §7.1 (cross-site gate, guest
  label, measured WebKit storage), §8 (limits), §9.1 (presence for apps).

Evidence marks: **[V path:line]** read in this tree at `d9b2c79`; **[to measure]** a browser
behaviour this repository has not measured, each one a step-0 measurement in §17 (M-n), each with
a stop rule.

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
- **Label hosts carry no cookie and no API.** nginx strips `Cookie` on every label host, in one
  `server_name *.${LEM_ORIGIN_SUFFIX}` block [V `deploy/nginx/templates/lem.conf.template:188-204`];
  the CP answers a label host only with the runtime, and only `GET`/`HEAD`
  [V `internal/cp/server/server.go:439-440`, `serve.go:251-255`]. The API's headers (`no-store`,
  `nosniff`, CORP, `no-referrer`) are set on the public host only [V `server.go:428-436`].
- **The session** is `__Host-lem_session`, `HttpOnly`, `Secure`, `SameSite=Lax`, host-only on
  `cp_origin` [V `internal/cp/auth/auth.go:61`, `:249-254`], idle 7 days, absolute 30 days
  [V `internal/cp/config/config.go:75-76`], swept every minute [V `server.go:275-276`]. Cookie
  routes refuse `Sec-Fetch-Site` other than `same-origin`/`none`, require the exact `Origin` on
  non-`GET` and upgrades, and bind the page's user (`Lem-User`) [V `server.go:503-516`, `:569-584`].
  These are CSRF controls: a non-browser client sets any header it likes.
- **Leases and sign-out.** The CP extends a connection's 300 s lease every 120 s while its user is
  active, its session valid and **the signaling socket that opened it** still connected (ADR-0002
  §10, [V `docs/adr/0002-identity-enrollment-and-connection-permits.md:728-736`]); a closed opening
  socket only stops the extension [V `internal/cp/live/hub.go:519-525`]. `SessionRevoked` (sign-out,
  expiry, a disabled user) revokes the session's connections and closes its sockets with **4001**
  [V `hub.go:655-688`], one code for all three [V `internal/protocol/wire/codec.go:109`].
- **Presence and consent.** A shared resource shows who is connected at all times, and the owner can
  stop sharing in one click (ADR-0010 §2 items 5-6 [V
  `docs/adr/0010-sharing-between-users.md:122-129`]; ADR-0013 §9.1 for apps), wherever its tab is
  [V `web/dashboard/src/components/sharing/Presence.tsx:16-19`]. Presence is read through cookie
  routes on `cp_origin` [V `internal/cp/live/sharesapi.go:58-59`]. Disconnecting one person is not
  built (ADR-0013 §9.1).
- **Program copy** (OSC 52) is allowed per browser, per user and machine, in `D`'s `localStorage`,
  set only in `D`'s chrome; a change reaches every open frame of that browser at once through the
  `storage` event [V `web/dashboard/src/runtime/program-copy.ts:16-39`, `:76-84`]. A guest's
  terminal is always Off [V `web/dashboard/src/runtime/connection.ts:440`].
- **The app content always starts at `/`** [V `internal/control/web/app-frame.js:126`]. The worker
  names `D` as the only foreign ancestor of every document it builds and of its "open in a new tab"
  page [V `label-sw.js:810`, `:895`].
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
2. **First credential (Q1), bound to the browser.** Every open, from the Workspace or a bookmark,
   takes one path: the tab's own host sets a **state** cookie, the tab goes to `app.lem.gg`, where
   the signed-in dashboard mints a code bound to that state's hash, and the tab exchanges the code
   at its host, which requires the state cookie. A code minted by anyone else is useless in this
   browser (§4).
3. **Refresh (Q2).** A **tab session**: `__Host-lem_tab` on the shell's host, `HttpOnly`,
   `SameSite=Strict`, a child of the dashboard session, for that one resource. Ending it, for any
   reason, revokes its connections at once (§5).
4. **Navigations into a tab (Q3).** The tab's own address is always `/`. Any other path, query or
   fragment in a loaded address is removed at once and shown on Lem's "Open this page?"
   interstitial; nothing reaches the app until an armed click. `POST` never (§6).
5. **The Lem bar (Q4).** Always says whose resource it is (**Yours** or **Someone else's**). For an
   app it is drawn on another origin: app script cannot read, rewrite, remove or navigate it (§3,
   §7).
6. **Presence and consent kept (S1-2).** The bar shows who is connected to a shared resource and
   gives the owner **Stop sharing**, through two tab routes (§7.3).
7. **Storage and sign-out (Q5).** Tab and Workspace are separately signed in to the app. A tab that
   learns its session was **signed out** clears the app's tab storage, open or at its next load;
   one whose session merely expired keeps it (§8).
8. **Terminals (Q6).** The shell frames `/__bb/term` on the same origin, so in a terminal's tab a
   compromised terminal frame owns the whole tab (§9, residual; §20 Q3 offers a separate origin).
   No URL ever becomes input; clipboard stays write-only; guests are always Off; a downgrade on the
   machine's page reaches open tabs.
9. **Unchanged (Q7).** Workspace frames, the app-sharing gate, direct only, relay metering, audit
   (plus two new events), the admin dashboard (§10).
10. **Same-site deployments (Q8):** off (§11). **Engine (Q9):** no change, no control version (§12).
11. **Publishing stays postponed.** The shell reuses ADR-0011 §6.2's page design (Lem at top level,
    the app framed, a code in the fragment, a `__Host-` session cookie) on `lemhost.app` label hosts
    only. It serves nobody without a Lem session in that same browser and access to that resource
    (§4), adds nothing to `lemhosted.app`, no visitor permit, no public route, no edge, and
    ADR-0011's build order (ADR-0011 §20) is unchanged.

## 3. Where the tab lives

```
App, in its own tab
tab https://r<core>.lemhost.app/                  T   tab shell: bar, tab session, signaling, permits,
│                                                     HP check (D's role); Lem code only
└─ iframe https://a<core>.lemhost.app/__bb/start  A   connection frame, unchanged
   └─ iframe https://a<core>.lemhost.app/<path>   A   content frame, unchanged; worker and jar

Terminal, in its own tab
tab https://r<core>.lemhost.app/                  T = R_t   tab shell
└─ iframe https://r<core>.lemhost.app/__bb/term   R_t       terminal frame, unchanged (§9: same origin)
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
topology `D` already drives. (A) is **not** a fallback: it gives app script the shell. So a listing
of `lemhost.app` turns own tabs **off for apps** (terminals keep them: their shell and frame are one
origin either way), unless a new design is reviewed. That is the trade put to the owner in §20 Q2.

### 3.2 What changes in the runtime

- **One more parent.** A resource frame (connection frame, terminal frame, `clear` page) accepts
  its parent at `D`'s origin, as today, **or** at `https://r<own core>.<suffix>[:port]`, its own core
  with the `r` prefix, computed from its own host, never from a message. Still only from
  `window.parent`, only when the parent is the top window, still with the `init` recomputation.
- **Where it posts.** Before `init`, `ready` goes to each of the two admitted origins with that
  exact `targetOrigin` (a window of the other origin receives nothing). From the accepted `init`
  on, every message goes only to the origin `init` came from; `clear.js` answers only the origin
  its `clear` came from. Today both post to `CP_ORIGIN` [V `lem-frame.js:138`, `clear.js:101`].
- **`init.path?`** (apps only): the content frame's first path and optional query, which the shell
  sends only after the interstitial's click (§6). ADR-0003 §5's path rules (starts with `/`, not
  `//`, no CR, LF or whitespace), no fragment, at most 2 KiB, and never under `/__bb`,
  `/__bitbang__/` or `/__lem/`: the schema refuses those. Absent: `/`. A terminal's `init` has no
  `path` (the schema refuses it).
- **`frame-ancestors`** add `https://r<core>.<suffix>[:port]` (the CP's or the worker's own host
  with the prefix swapped) on `/__bb/start` and `/__bb/clear` (the CP), and on every document the
  worker builds: app documents (`reframe`) and its "open in a new tab" page (`newTabPage`)
  [V `label-sw.js:810`, `:895`]. On `/__bb/term` they add `'self'`. Nothing else may frame them.
- **`r` hosts** serve, besides `/__bb/term` and its files [V `serve.go:267-269`, `:313-320`]: the
  shell to a top-level document (`Sec-Fetch-Dest: document`, `Sec-Fetch-Mode: navigate`) on any path
  outside `/__bb/`, `/__bitbang__/` and `/__lem/`, and at `/__lem/tab/start` and `/__lem/tab/land`;
  the shell's own files, and only those (its build closure, as `roleFiles` lists files today),
  under `/__lem/tab/`; and the tab API (§5.2). A document request with `Sec-Fetch-Dest` `iframe`,
  `empty` or absent gets the refusal page. `a` hosts serve none of it (`not_found`).

### 3.3 The shell document

- Built from the dashboard's code as a second entry (`tab.html`): it reuses the dashboard's
  connection driver (permit, signaling, HP check, reconnect cap, relay fallback), frame host,
  program-copy and presence logic, with its API pointed at the tab session; no second copy of that
  code. Tailwind and the UI kit, as the dashboard.
- Headers: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';
  img-src 'self' data:; connect-src 'self' wss://<own host>; frame-src <the a host, exactly> (apps)
  or 'self' (terminals); worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors
  'none'`; `Cross-Origin-Opener-Policy: same-origin`; `Cross-Origin-Resource-Policy: same-origin`;
  `Permissions-Policy` as `D`'s [V `serve.go:371-379`] plus `clipboard-read=()`;
  `Referrer-Policy: no-referrer`; `Origin-Agent-Cluster: ?1`; `Cache-Control: no-store`;
  `X-Robots-Tag: noindex`. No web app manifest in this build (§13).
- **bfcache.** On `pageshow` with `persisted`, the shell re-reads `/__lem/tab/me` before showing
  anything, so a page restored after sign-out shows the signed-out state.

## 4. Opening a tab: the first credential (Q1)

### 4.1 One way in, for every open

1. **Start.** Every open loads `https://r<core>.<suffix>/__lem/tab/start`, nothing else in the URL:
   - the Workspace's "Open in its own tab" first writes an **intent** in `D`'s own `localStorage`
     (`lem.tab.intent.v1.<label>`: the time; single use; 60 s), then opens that URL with
     `window.open(url, '_blank', 'noopener')` in the click;
   - any load of an `r` host without a live tab session (a bookmark, a typed address, history)
     keeps the requested path for the interstitial (§6) and calls
     `location.replace('/__lem/tab/start')`.
2. **State.** The CP answers `/__lem/tab/start`, and only that path, with the shell and a fresh
   **state**: `__Host-lem_tab_state=<S>`, 32 random bytes, `Secure`, `HttpOnly`, `SameSite=Lax`,
   `Path=/`, `Max-Age=300`. It stamps `H(S)` into the `no-store` document.
3. **To the dashboard.** The shell calls
   `location.replace('https://app.lem.gg/tab/<label>#s=<H(S)>')`, `<label>` its own host's first
   label.
4. **The dashboard decides.** `/tab/<label>` is a dashboard page, a `GET` with no side effect. It
   reads and removes the fragment (`replaceState`). Then:
   - signed out: the normal sign-in with `return_to=/tab/<label>` [V
     `internal/cp/auth/returnto.go:24-33`]; the fragment does not survive it, and a page with no
     `s` restarts the open with `location.replace` to the label's `/__lem/tab/start` (step 1);
   - `<label>` not exactly `r[a-z2-7]{20}`, or not among the user's own resources and active
     shares (labels computed as for frames): "Not found", and nothing else;
   - a fresh intent for that label in `D`'s `localStorage`: consumed, and on to step 5;
   - otherwise Lem's confirm page: "Open *grafana* on *nas* in its own tab?", **Open** and
     **Cancel**, armed as §6 says. Like every dashboard page it shows the machine-notices banner
     (ADR-0007 §3.4).
5. **Mint.** `D` sends `POST /v1/tabs {user_id, machine_id, resource, share_id?, copy?, state}`,
   `state` being `H(S)`: a cookie route, so `Sec-Fetch-Site`, exact `Origin`, live session and
   `Lem-User` apply. The CP authorises exactly as `POST /v1/connections`: the machine's owner, or
   the grantee of an active, unexpired share of that resource (an app share only where `app_sharing`
   is on); anything else is the uniform `not_found`. It mints a **code**: 32 random bytes, hashed in
   memory, bound to (session `sid`, user, machine, resource, share, the label host, `state`), valid
   **60 s**, single use. It answers `201 {url}`, `url =
   https://r<core>.<suffix>[:port]/__lem/tab/land#<code>`, built from those IDs alone. `D` calls
   `location.replace(url)`.
6. **Exchange.** The shell at `/__lem/tab/land` reads the fragment, removes it
   (`history.replaceState(null, '', '/')`), and only then sends `POST /__lem/tab/session {code}` to
   its own host. The CP requires: `Host` the code's label host; `Origin` exactly that origin;
   `Sec-Fetch-Site: same-origin`; the state cookie, with `H(S)` equal to the code's `state`; the
   code known, unexpired, unspent; its session live, its user active, the access still valid. Any
   failure is the uniform `not_found` and spends the code. On success it spends the code (kept until
   it would have expired, to recognise a replay), deletes the state cookie, creates or refreshes the
   tab session (§5) and sets `__Host-lem_tab`. If M-11 shows a document reached cross-site does not
   send the new `Strict` cookie, the shell then calls `location.replace('/')` once.
7. **Replay.** A code presented a second time is refused, **and** the tab session the first
   exchange made is ended, its connections revoked (§5.3). The legitimate shell, finding its code
   spent, says "This link was already used" and offers **Open again** (step 1).

### 4.2 What the binding stops

- **An attacker's code in a victim's browser.** Mallory can mint codes for her own resources with a
  script (CSRF controls do not stop a non-browser client). Each is bound to the hash of a state
  cookie only Mallory's browser holds. In the victim's browser the exchange finds no matching state
  and refuses: no tab session, no bar, no request to her app. A `__Host-` cookie cannot be set by
  another host, so she cannot plant her state either.
- **Sending a victim to Mallory's label.** `r<mallory core>` starts an open, the victim's dashboard
  finds no such label for the victim: "Not found". Someone not signed in to Lem reaches the sign-in
  page and nothing else. So no Lem-hosted content reaches a browser without a Lem session and access.
- **A forged `#s=` on the dashboard page.** It can only make the victim's dashboard mint a code for
  the victim's own resource into the victim's own tab; the code never reaches the forger (a
  fragment of another origin's window), and the exchange needs the forger's state cookie, which the
  victim's browser lacks. The intent only skips the confirm for a label the user clicked in the
  last 60 s.

### 4.3 Why this shape

- **No `GET` mints.** The CP's rule that `GET` routes have no side effect beyond starting a sign-in
  [V `internal/cp/server/server.go:30`] holds.
- **No open redirect.** The caller names a resource by IDs (or a 21-character label `D` resolves);
  the CP builds scheme, host, port and path. There is no return URL to choose.
- **Fragments, not queries.** A fragment reaches no server, log or `Referer`, the leaks ADR-0011
  §6.4 names. Both pages remove it before any other request and send `Referrer-Policy: no-referrer`.
- **Credentials only at `app.lem.gg`.** The shell never shows a sign-in or re-authentication form;
  its signed-out state is a link that starts an open (ADR-0007; ADR-0003 §7).
- **One path.** The Workspace and a bookmark differ only in whether the confirm click was already
  made in `D`'s chrome (the intent).

## 5. The tab session (Q2)

### 5.1 What it is

- Cookie `__Host-lem_tab`: 32 random bytes; `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no
  `Domain`, so host-only on that `r` host; `Max-Age` up to the parent session's absolute expiry, so
  it survives a browser restart [to measure, M-5].
- **One per (parent `sid`, host).** A later exchange for the same host in the same browser refreshes
  that row (new secret, same identity); two tabs of one resource share it, as they share the
  browser's cookie jar. Sockets and connections belong to the row, not to the secret.
- Row `tab_sessions` (migration 17): hash, parent `sid`, user, machine, resource, share, host, the
  terminal's copy mode, created, last used, ended and why. At most 64 live rows per parent session
  (the oldest ends); ended rows are kept, without the secret, until their cookie's `Max-Age` would
  have run out (§8). Codes in memory: at most 20 live per user and 10,000 in all; past either,
  `POST /v1/tabs` answers `429 rate_limited`.
- **Bounded by its parent:** valid only while the parent session is live (idle and absolute
  expiry), its user active and, for a guest, its share active and unexpired. Checked at every tab
  API call and every lease extension. Using a tab does **not** touch the parent session's idle
  timer (§20 Q9): a user who lives in tabs comes back through `D`, and its notices, at least every
  7 days.

**Why not a re-bounce.** A connection's permit is single use, and its lease is extended by the CP,
not the browser; what a tab open for hours needs is a credential for a **new** connection (a network
change, a host close, a CP restart) and for its own signaling socket. A re-bounce would navigate the
tab away from the app for each. Safari sends no third-party cookie to make it silent.

### 5.2 The tab API (on `r` hosts, Lem code only)

| Route | Does | Requires |
|---|---|---|
| `POST /__lem/tab/session` | The exchange (§4.1 step 6) | The code and the state cookie |
| `GET /__lem/tab/me` | What `D` would put in `init` (IDs; an app's `upstream`; a terminal's `scroll`), the bar's names (resource, machine alias, owner's name for a share), the signed-in user's name, role, `held`, the copy mode; or the ended state and why (`signed_out`, `expired`, `share_ended`, `gone`) | Tab session, or an ended row's cookie |
| `POST /__lem/tab/connections` | `connection.create` for the session's one resource: the body is `{fp_b, transport}`, the rest comes from the tab session; the same CP code path and checks as `POST /v1/connections` | Tab session, exact `Origin` |
| `GET /__lem/tab/signaling` | A signaling socket carrying the signaling channel's connection messages and heartbeat for connections made under this tab session only, and `tab.copy` (§9) | Tab session, exact `Origin` |
| `GET /__lem/tab/presence` | `presence.response` for this one resource: for the owner, as `GET /v1/machines/{id}/presence` filtered to it; for a guest, as `GET /v1/shared/{share_id}/presence` | Tab session |
| `POST /__lem/tab/shares/{share_id}/revoke` | The owner's **Stop sharing** for a share of this resource, as `POST /v1/shares/{share_id}/revoke`; anything else `not_found` | Tab session of the owner, exact `Origin` |

- **Every route** refuses `Sec-Fetch-Site` other than `same-origin` (absent included), a missing or
  different `Origin` on non-`GET` and upgrades, and any host but the session's. App script at
  `a<core>` is same-site with the shell, so its request carries the `Strict` cookie; it is refused
  on `Origin` and on `Sec-Fetch-Site: same-site`. Rate limits as the dashboard's routes. Responses
  carry the API headers (`no-store`, `nosniff`, `Cross-Origin-Resource-Policy: same-origin`,
  `Referrer-Policy: no-referrer`), which today only the public host gets [V `server.go:428-436`].
- **The cookie gate, exactly.**
  - nginx: `map $host $lem_tab_cookie { "~^r[a-z2-7]{20}\.<suffix escaped>(:\d+)?$" $http_cookie;
    default ""; }` and, inside the label server, `location ^~ /__lem/tab/ { proxy_set_header Cookie
    $lem_tab_cookie; … }`. A separate `server` block for `r` hosts would never be chosen, since
    nginx prefers the existing wildcard name. Every other label location keeps `Cookie ""` [V
    `lem.conf.template:203`]. The harness's template (`e2e/config/nginx.conf.template`) gets the
    same map, so the lanes run the gate.
  - CP: reads `__Host-lem_tab` and `__Host-lem_tab_state` only inside the tab handlers, only on an
    `r` host, only when the raw request path (`RequestURI`, before any cleaning) is exactly one of
    §5.2's routes; a non-canonical path (`/x/../__lem/tab/me`, `//__lem/tab/me`, an encoded slash
    or dot) is `not_found`. nginx chooses a location from the normalised URI but passes the raw
    one, so neither side alone is the gate.
- **Leases.** ADR-0002 §10's conditions, read for a tab connection: its user active, its **tab
  session and parent session** valid, and **the tab signaling socket that opened it** connected. A
  closed tab therefore ends its connections within 300 s, as a closed dashboard tab does.

### 5.3 What ends it

**Rule:** ending a tab session, for any reason, sends `policy.revoke{permit_ids}` for every
connection opened under it and closes its sockets, at once; it never only stops extending.

| Event | What happens | Bound |
|---|---|---|
| Sign out, sign out everywhere | Parent revoked; its tab sessions end `signed_out`; the session's connections revoked (ADR-0002 §10); tab sockets closed 4001 | Seconds |
| Session idle or absolute expiry | As sign-out, but `expired` | The sweep (≤ 60 s) plus delivery |
| User disabled (admin) | As sign-out, `signed_out`; `permit_ids` of all the user's connections | The sweep or the next request, plus delivery |
| Stop sharing, leave, block, takedown | `policy.revoke{grants}` closes every lease under the grant (ADR-0013 §9.2); the tab session ends `share_ended` | Seconds |
| Share expiry | Engine timer; the tab session ends at its next check | At `not_after` |
| Machine removed, resource deleted | As today; the tab session ends `gone` | Seconds |
| Code replayed | That tab session ended (§4.1 step 7) | Seconds |
| App sharing turned off (configuration) | No new guest app permit, as ADR-0013 §7.1 | Next connection |
| CP cannot reach the engine | No `lease.extend` | ≤ 300 s |

The engine stays the enforcer: a tab connection is a permit and a session as any other, admitted at
every SYN (ADR-0013 §6.1).

## 6. Navigations into a tab (Q3)

**Today** no outside site can make the browser load an app path with the app's cookies (ADR-0003
§6.1). **Rule, kept:** no URL that arrives at a tab reaches the app with the jar's cookies unless the
user chose it in Lem's chrome, and nothing the browser remembers (reload, back and forward, session
restore) can stand in for that choice.

- **`Sec-Fetch-Site` cannot tell.** A link clicked in a mail or chat app, a drag and drop or an OS
  share sheet arrives as `none`, exactly as a typed address or a bookmark does. So provenance is not
  used at all.
- **The tab's address is always `/`.** The shell's first act, before any request, is
  `history.replaceState(null, '', '/')` if its URL has any other path, a query or a fragment. The
  path and query it found are kept in memory only (and in its own `sessionStorage` across the §4.1
  bounce, removed as soon as they are shown). Reload, back and forward, and session restore all
  load `/`. The bounce and its return use `location.replace`, so they leave no entry.
- **`/`, no query, no fragment:** the front page, as the Workspace opens it.
- **Anything else:** Lem's interstitial, before anything connects: "A link wants to open this page
  of *grafana*:" and the path and query in full, percent-encoded, wrapped, never shortened;
  **Open this page** and **Go to the front page**. The app is not framed, no connection is made and
  no request reaches the app until a click. **Open this page** sends the path and query as
  `init.path` (§3.2), never the fragment: a hash-routed app opens at that path's front. A path under
  `/__bb`, `/__bitbang__/` or `/__lem/` is never offered: the front page.
- **Armed buttons.** The interstitial's and the confirm page's (§4.1) buttons follow ADR-0003 §7's
  rule for the copy question: they take nothing until 800 ms after the later of the page becoming
  visible and focused and the last press anywhere, and a click counts only when its press began on
  the button while armed. A popup or pop-under timed onto a double click lands on nothing.
- **`POST`, any other method:** refused by the CP on `r` hosts (`GET`/`HEAD` only, but for the tab
  API), as today [V `serve.go:252-255`].
- **Terminals** ignore path, query and fragment entirely (§9).

Why the interstitial and not always the front page: the owner's own links (a media item sent from
his phone) keep working with one armed click, and no URL reaches the app without one.

## 7. The Lem bar and what app script can do (Q4)

### 7.1 The bar

- One line, 32 px, above the frame, drawn by the shell: Lem's mark; the fixed **whose** mark, always:
  **Yours** on the user's own resource, **Someone else's app** / **Someone else's terminal** on a
  share, as the Workspace's [V `web/dashboard/src/components/sharing/Presence.tsx:593-609`]; the
  resource's name; the machine ("nas", or "Alice's nas" for a share) and, for a share, the role
  (**Can use**, **Can type**, **View only**); the presence indicator (§7.3); the connection's state
  and **Reconnect**; **Workspace**, a link that opens `app.lem.gg/workspace` in a new tab.
- Its panel (from the indicator or the mark) adds who is connected and "Signed in to Lem as
  *name*", the account the tab session belongs to.
- Names come from the CP (`/__lem/tab/me`) and are set as text, never markup, never from the frame;
  the document title is "*grafana* · *nas*". This is what replaces the chrome `D` draws around a
  frame today (ADR-0003 §5).
- Paused, ended and signed-out states say what the Workspace says (ADR-0013 §11).

### 7.2 What app script can do, and what it gains (app tabs; terminal tabs are §9)

| Attempt | In (B) | Bound |
|---|---|---|
| Read or rewrite the bar, the shell's DOM or memory | SecurityError: another origin | Same-origin policy |
| Read the permit, host key, tab session, code | Not reachable through the DOM; the cookie is `HttpOnly` | — |
| Use the tab API or socket from `a<core>` | Refused: `Origin`, `Sec-Fetch-Site: same-site` (§5.2) | CP checks |
| Navigate the tab (`top.location`) | Refused: no `allow-top-navigation` (ADR-0003 §4), and the sandbox attribute is in the shell's DOM | Sandbox |
| Traverse the tab's history (`history.back()` past its own entries) | [to measure, M-4]; every entry of the tab is `/` (§6) | At worst the tab reloads its own front page |
| `window.open('')`: a top-level `about:blank` realm on `a<core>` (ADR-0003 §7) | With the shell's COOP the popup should get no opener [to measure, M-3]; it lands in the tab's first-party partition | Only that app's own data, as today |
| Navigate the shell through a popup's `opener.top` | Blocked if M-3 holds; else a tabnab of the Lem tab, which then shows the attacker's address | COOP |
| Draw a fake bar or a fake Lem sign-in inside its area | Possible, as today in the Workspace | The real bar stays above; Lem never asks for credentials outside `app.lem.gg` and the IdP |
| Go full screen and hide the bar | Possible (`allow="fullscreen"`) | The browser's own exit notice |
| Spectre-class reads of the shell | Possible: the shell is on `lemhost.app`, where any label, a hostile shared app's included, may share its process; `D` on `app.lem.gg` is site-isolated from them today. `Origin-Agent-Cluster: ?1` asks for separation [to measure, M-9] | Permits are bound to the certificate's fingerprint and single use; what is exposed is mainly the TURN credentials (the user's relay allowance) and the tab's resource names |

**The shared app's owner against the guest.** Everything above, plus what ADR-0013 §7.1 already
records. New at top level: its content is same-site with the guest's own tabs, so `Domain=lemhost.app`
cookies can evict the guest's other `__Host-lem_tab` cookies (they re-open; their apps' data is then
cleared, §8: a nuisance, not access). It gains no Lem authority: `lemhost.app` holds no dashboard
session, and §4.2 keeps it from putting its own tab in front of anyone.

**A sandboxed different-origin bar inside an (A) shell** was considered: app script owns the top
document there and can remove or cover the bar's frame. Not worth building.

**Residual, plainly:** app content in a tab can still do what ADR-0003 §7 lists for a frame (drive
and relay its own connection while the tab is open, plus the 300 s lease); phish inside its area;
cover the bar in full screen; read the shell's memory through a side channel where processes are
shared; evict the user's other tab cookies on `lemhost.app`.

### 7.3 Presence and consent (ADR-0010 §2 items 5-6)

- On a resource that is shared (the owner's, with any active share) or is a share (the guest's), the
  bar shows a compact indicator: the number of people connected besides the user, and a dot while
  someone else is in. Its panel lists them by name with their mode, as the Workspace's presence
  line; a join or a leave shows a short note in the bar.
- The shell reads `/__lem/tab/presence` as the Workspace reads presence: every `PRESENCE_POLL_MS`
  while the page is shown, not while it is hidden, and at once when it is shown again
  [V `web/dashboard/src/lib/presence-store.ts:22-36`].
- **The owner** gets **Stop sharing** on each person's line (armed as §6), through
  `/__lem/tab/shares/{share_id}/revoke`. Disconnecting one person is not built anywhere (ADR-0013
  §9.1); when it is, it comes here too.
- **A guest** sees the owner and the other participants, as in the Workspace.

## 8. Storage and sign-out (Q5)

- **Two sign-ins.** The tab's app storage is the first-party partition of `a<core>`; the
  Workspace's is `a<core>` under `lem.gg`. Storage, Cache and IndexedDB, so the worker and its jar,
  differ in every engine; the app sees two browsers and the menu says so (§13). Native cookies that
  app script sets `SameSite=None` are shared between the two on Chromium with third-party cookies
  allowed.
- **Session cookies** of the app still end when the browser's session does: the worker's sweep is
  unchanged [V `label-sw.js:731-740`]. The motive is `localStorage`, IndexedDB and persistent
  cookies.
- **Signed out, tab open:** its socket closes 4001, which also means expiry. The CP records why the
  tab session ended before it closes the socket; the shell asks `/__lem/tab/me` and acts on the
  answer:
  - `signed_out` (sign-out, sign out everywhere, a disabled user): it removes the app frame, frames
    `a<core>/__bb/clear` (same-site, so it reaches the tab's partition), waits for `cleared`, then
    shows "Signed out of Lem" with **Sign in**;
  - `expired`: it keeps the app's data and shows "Your Lem session ended" with **Sign in**, as the
    Workspace's frames keep theirs when a session expires.
- **Signed out, tab closed:** at its next load, the cookie names an ended row: `signed_out` clears
  first, before any open or frame; `expired` does not.
- **Cookie gone, marker kept.** The shell keeps a non-secret marker in its own `localStorage`
  (`lem.tab.v1`: that a tab session existed here). A load that finds the marker but no tab cookie
  at all (evicted by a cookie flood, or cookies cleared without site data) clears `a<core>` first:
  it cannot tell why the cookie is gone, so it takes the safe side, at the cost of one app sign-in.
- **No top-level hop at sign-out** through every tab's origin: it is one navigation per origin,
  fails half-way on a closed lid, and reaches only the tabs this sign-in opened (§20 Q4).
- **A share that ends** clears the guest's tab origin as the Workspace does (ADR-0013 §7.1), when the
  tab learns the end.
- **What `clear` cannot reach:** native cookies an app set with `Domain=lemhost.app` (`clear.js`
  expires only the host's own, path `/` [V `internal/control/web/clear.js:71-76`]), as today.
- **On a shared computer:** after Lem sign-out, apps opened in their own tab but closed keep their
  data, the app's own sign-in included, in that browser profile until the tab's address is opened
  again there. Nobody reaches the app through Lem without signing in (the tab session is dead; `a`
  hosts refuse top level), but the profile's data is readable with the browser's developer tools or
  from disk, as any website's. The sign-out page says: "Apps you opened in their own tab keep their
  data in this browser until you open them here again."

## 9. Terminals in their own tab (Q6)

- **Layout:** the shell at `r<core>` frames `/__bb/term` on the same origin; `term.js` is unchanged
  but for accepting its parent there (§3.2).
- **Same origin, honestly.** With `allow-scripts allow-same-origin` on a same-origin child, the
  sandbox is no boundary. A compromised terminal frame (a bug in xterm, which parses hostile output
  routinely, or in `term.js`; ADR-0003 §4) owns the whole tab: it can rewrite the bar, navigate the
  tab to a phishing page, and use the tab API through the shell's own `fetch` (that terminal's
  connections and, for the owner, Stop sharing on it). In the Workspace it can do none of that to
  `D`. It still cannot reach `D`, another resource or another tab's origin, or read the clipboard;
  and it already had what matters most, the owner's shell on that machine. §20 Q3 offers the
  alternative, a terminal shell on an origin of its own.
- **No URL is input.** The shell never passes path, query or fragment to the terminal; its `init`
  has the fixed fields only, and the schema refuses `path` on a terminal's `init`. The only fragment
  read is the code at `/__lem/tab/land`, which goes to the exchange and nowhere else.
- **Program copy.**
  - **Guests: always Off.** For a tab session with a share, the CP stores `off` whatever the body
    said; the frame's SYN declines copies and the bar never asks, as in the Workspace.
  - **The owner:** the mode comes from `D`'s storage, set in `D`'s chrome only, carried in
    `POST /v1/tabs` (exact `Origin`) into the tab session, and returned by `/__lem/tab/me`; no URL,
    query or fragment can set it. **Off**: no question. **Ask first**: the question is asked in the
    bar under ADR-0003 §7's rules (the 800 ms arming, presses that began on the button, focus and
    the 3 s input window); **Allow** and **Not now** hold for that tab's page only, and nothing is
    stored on `r<core>`. **Allowed**: as in the Workspace. The bar also offers **Off for this tab**.
  - **A downgrade reaches open tabs.** When `D` lowers a machine's mode (to Ask first or Off), it
    sends `POST /v1/tabs/copy {machine_id, copy}`; the CP lowers the mode of that session's live tab
    sessions for that machine (never raises it) and pushes `tab.copy {copy}` on their sockets; the
    shell passes it to the frame as `D`'s `copy` message does. Seconds. A raise reaches tabs opened
    after it.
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
- **Presence and consent** (§7.3): tab connections appear in others' presence as any connection,
  and a tab shows presence as the Workspace does.
- **Limits:** a guest's tab connection counts in his 2 connections per app, the share's 8 and the
  engine's guest caps (ADR-0013 §8). **Direct only** and **relay metering** follow the connection
  create path, unchanged: the guest's own allowance for a guest.
- **Audit** (§14), **revocation** (§5.3).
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
  `sid` included; the engine sees what it sees today. No new claim: the permit binds no origin or
  presentation, and the engine's `Origin` rule computes `a<core>` from the lease, unchanged with the
  shell on `r<core>`. Every engine the CP accepts serves its owner's tabs; guest app tabs need
  control version 4 (Lem Engine 0.1.9), as guest app connections do.
- **Control channel:** no change, no version.
- **Browser ↔ CP** (`docs/protocol/messages.md`, with the code): `tab.create.request` (with
  `state`) and `tab.create.response`, `tab.copy.request` on `cp_origin`; `tab.session.request`,
  `tab.response`, `tab.connection.create.request` on label hosts, and the two presence routes'
  existing bodies; the tab signaling socket uses the signaling channel's connection messages and
  heartbeat, plus `tab.copy`; `me.response` gains `own_tab?: true`.
- **Frame channel:** `init.path?` (apps); the parent-origin and `targetOrigin` rules of §3.2.
- **Store:** migration 17, `tab_sessions` (§5.1). Codes live in memory: a CP restart forgets them,
  which costs **Open again**.
- **Dashboards:** one build with the CP, as today; a stale shell reloads on the frame's `ready`
  build check, as `D` does.

## 13. Interface

Vocabulary: "app", "terminal", "Workspace", "Lem Engine". `lemhost.app` is never shown by Lem.

- **Where.** "Open in its own tab" on a Workspace tab's menu, for the owner and for a guest (today a
  guest's tab gets none of the owner's items, Rename, Details or Share
  [V `web/dashboard/src/components/workspace/Panes.tsx:161-163`]: this one is added for both), and
  on the resource's Details. Its description: "Opens without the Workspace. You sign in to the app
  once more there."
- **Safari, once per app:** a line over the app's pane in the Workspace: "Safari forgets sign-ins
  inside the Workspace. Open *grafana* in its own tab to stay signed in." **Open in its own tab** ·
  **Dismiss**. Kept in `D`'s `localStorage`, removed at sign-out. Shown on WebKit only; detection is
  display only.
- **Confirm page** (§4.1), **interstitial** (§6), **bar and panel** (§7), in the words given there.
- **Sign-out page:** the line of §8.
- **Home Screen:** Safari's "Add to Home Screen" works as a bookmark of the tab's `/`. No web app
  manifest in this build: a standalone web app has storage of its own on iOS (M-6).
- **Not available:** an engine too old for a guest app tab is the uniform not found, as in the
  Workspace; a same-site deployment shows no menu item.

## 14. Audit

The existing permit audit records only refusals [V `internal/cp/audit/audit.go:66-67`]; a guest's
connection is `share.connected` (ADR-0013 §9.3). New, in the closed set:

- `tab.opened`: one per exchange; actor, session, machine, resource, grant (for a share), network.
- `tab.code_reused`: a replayed code, or a code refused for a missing or wrong state (§4.1); actor,
  session, resource, network.

No path, code, state, query or app content is ever recorded. Tab endings follow `session.revoked`
and the `share.*` events; a Stop sharing from a tab is `share.revoked`, as from the dashboard.

## 15. Threats

| Actor | Target | Control | Residual |
|---|---|---|---|
| Another Lem user (Mallory) | Put her own app or terminal, under Lem's bar, in the victim's browser | Code bound to a state cookie only the minting browser holds; labels resolved by the victim's own dashboard; the bar's **Yours** / **Someone else's** mark and account (§4.2, §7.1) | — |
| Another site | Mint a tab, choose its target | No `GET` mints; exact `Origin`, `Sec-Fetch-Site`, `Lem-User` on `POST /v1/tabs`; URL built by the CP (§4) | Lem's confirm page shown unprompted |
| Another site, mail or chat link | An app path with the user's cookies | Every non-`/` URL is removed and shown on the armed interstitial; `POST` refused (§6) | The user clicks **Open this page** on a hostile link, reading its path |
| Another site | Double-click a Lem button | ADR-0003 §7's arming on the confirm, interstitial and Stop sharing buttons (§6) | — |
| Network, logs, `Referer`, history sync | The code | Fragment, removed before any request; `no-referrer`; 60 s, single use, host- and state-bound | — (a stolen code without the state cookie is refused) |
| App content (own app compromised, or a shared app's owner) | The bar, permit, tab session, signaling | Another origin; sandbox in the shell's DOM; tab API `Origin` and `Sec-Fetch-Site` (§5.2, §7) | Side-channel reads where processes are shared (TURN credentials); fake UI inside its area; full screen |
| App content | Navigate or tabnab the Lem tab | No `allow-top-navigation`; COOP; every tab entry is `/` | Popup `opener` and history traversal [to measure, M-3, M-4] |
| App content | Phish a Lem sign-in | Sign-in only at `app.lem.gg` and the IdP; the shell has no form | A user who signs in to a fake form anyway |
| App content (any, on `lemhost.app`) | The user's other tabs | `__Host-` cookies cannot be shadowed | Eviction by cookie flooding: re-open, the app's data cleared; `lemhost.app`'s reputation if an app phishes in a tab |
| App content | Persist after sign-out | Tab clears on `signed_out`, open or at next load; marker when the cookie is gone (§8) | Closed tabs' data on a shared computer until reopened |
| Compromised terminal frame (xterm or `term.js` bug) | The terminal's tab | None inside the tab: same origin (§9) | Bar spoofing, tab navigation, that terminal's tab API; §20 Q3 |
| Hostile terminal output | Type, read the clipboard | No URL input; write-only clipboard; copy rules of ADR-0003 §7; guests Off (§9) | As ADR-0003 §7 (pastejack) |
| A link | Set program copy or type a command | Mode only from `D`'s `POST`; no URL member reaches `term.js` | — |
| A program that abuses copy | Keep copying after the user turned it off | Downgrade pushed to open tabs (§9) | The seconds of delivery |
| Ex-guest | Keep using a tab | Tab session checks the share at every call; ending revokes its connections; engine expiry (§5.3) | What he already downloaded |
| Owner | Not knowing who is in his shared resource while in a tab | Presence and Stop sharing in the bar (§7.3) | Disconnect one person is not built (ADR-0013 §9.1) |
| Thief of `__Host-lem_tab` | The resource | `HttpOnly`, host-only, bound to the parent session; ends with it | Until the parent session ends, for that one resource |
| CP database only | Grant a tab | A `tab_sessions` row gives no more than the live session row it can already write (ADR-0013 §6.4); the engine checks every permit and grant | As ADR-0013 §6.4 |
| Compromised CP | Everything | — | As ADR-0002 §12: no new power |

## 16. Tests

Each `SECURE:` (Go) or `[secure]` (Playwright, vitest) test plants the attack and fails with its
control removed. Lanes as ADR-0013 §13; `runtime-e2e` is `scripts/runtime-e2e.sh`. **Every
`[secure]` spec in `web/tests-runtime` gets an entry in `web/tests-runtime/fakecp/mutations.json`**
(the control removed, the spec that must then fail), so `scripts/runtime-mutations.sh` checks it.

| ID | Attack, expected result | Control | Where, lane |
|---|---|---|---|
| OT-01 | `GET /tab/<label>` from `evil.test`, typed, and after sign-in → no code minted; `POST /v1/tabs` without `Origin`, with a foreign one, `Sec-Fetch-Site: cross-site`/`same-site`, another `Lem-User`, another user's resource, an ended share, an app share without `app_sharing`, no `state` → refused, no code | §4.1 | `internal/cp` unit; probe |
| OT-02 | `POST /v1/tabs` with any URL, host, path or unknown member → `bad_request`; the answer's URL is always `https://r<core of that resource>…/__lem/tab/land#…` | §4.3 | `internal/cp` unit |
| OT-03 | Code used twice (second refused, the first tab session ended **and its connection closed ≤ 5 s**), after 61 s, at another label host, with `Origin` of `a<core>`, after the parent signed out → `not_found` | §4.1, §5.3 | `internal/cp` unit, fake clock; probe |
| OT-04 | `[secure]` after landing: no fragment in `location` on either page; the upstream's requests, `document.referrer` in the content frame and every request but the exchange carry no code or state | §4.1, §4.3 | `own-tab.spec.ts`, three browser lanes |
| OT-05 | Cookie attributes exactly §4.1 and §5.1; tab API without cookie, with another host's, from `a<core>` (same-site `Origin`), `Sec-Fetch-Site` absent/`same-site`/`cross-site`, on an `a` host → refused; API headers present | §5.2 | `internal/cp` unit; probe |
| OT-06 | `[secure]` hostile app in its own tab: `top.document`, the tab API with credentials, the tab socket, `top.location`, `history.back()`, `window.open('')` then `opener.top.location`, forged `init`/`copy` posted to the shell → each fails; the bar's text and box unchanged | §7.2 | `hostile.spec.ts` in a tab, three lanes |
| OT-07 | `[secure]` `evil.test` link, `window.open` and a typed address (`none`) to `r<core>/x?y`, `/?y`, `/#/admin` → URL becomes `/` before any request; interstitial shows the whole path; the upstream records nothing until **Open this page**; then a reload, `history.back()`/`forward()` and a browser restart → `/` or the interstitial, never `/x`; **Go to the front page** → `/`; cross-site `POST` → refused | §6 | `own-tab.spec.ts` |
| OT-08 | `[secure]` interstitial, confirm page and Stop sharing: a click within 800 ms of showing or focus, and a press that began off the button, do nothing | §6 | `own-tab.spec.ts`; vitest |
| OT-09 | `init.path` vectors: query kept, fragment refused, `/__bb/x`, `/__bitbang__/x`, `/__lem/x`, `//h`, CR/LF → refused; terminal `init` with `path` → refused | §3.2 | `lem-wire` vectors; `node --test` |
| OT-10 | `[secure]` terminal tab opened with `?c=ls%0a`, `#ls%0a`, path `/ls%0a` → the engine's terminal receives no byte until a key | §9 | runtime-e2e |
| OT-11 | `[secure]` the shell's `Permissions-Policy` has `clipboard-read=()`; the shell bundle contains no `clipboard.read`, `readText`, `execCommand('paste')`; per engine: Chromium rejects a planted `readText()`, Firefox and WebKit return no text without the user's own Paste confirmation; an OSC 52 query is not answered | §9 | runtime-e2e, three lanes; dashboard check |
| OT-12 | `[secure]` owner: mode Off → no copy, no question; Ask → question in the bar, Allow holds for the page only; `?copy=allow`, a fragment, a `copy_ask` storm → nothing granted; guest tab with `copy: "allow"` in the body → stored `off`, SYN declines, no question; lowering the machine to Off in `D` with a tab open → the tab's next copy refused within 5 s | §9 | runtime-e2e `copy.spec.ts` in a tab; `internal/cp` unit |
| OT-13 | `[secure]` a resource or owner named `<img src=x onerror=…>` → text in the bar and title; an owner's tab shows **Yours** and the account; a guest's shows **Someone else's** and the role | §7.1 | `own-tab.spec.ts`; vitest |
| OT-14 | Sign out with a tab open → its connection closed ≤ 5 s, `me` says `signed_out`, app canaries cleared; parent expired (clock) → `expired`, canaries kept; stop sharing with a guest's tab open → closed ≤ 5 s, ended text; user disabled → closed; a bfcache restore after sign-out shows signed out | §5.3, §8 | probe; `own-tab.spec.ts` |
| OT-15 | `[secure]` canaries (storage, IndexedDB, Cache; not `SameSite=None` cookies) in the tab are not visible in the Workspace frame and back; a restart keeps the tab's on every engine; sign out with the tab closed, then load it → cleared before the app frame loads; tab cookie deleted, marker kept → cleared | §8, M-1 | `frame-site.spec.ts`, own-tab profile |
| OT-16 | Samesite lane: no `own_tab` in `me`; `POST /v1/tabs` and `/__lem/tab/*` → `not_found`; `r` host top level → refusal page | §11 | probe (samesite); `internal/cp` unit |
| OT-17 | A frame given `init` by a top-level `r` host of another core, by `a<own core>`, by a parent that is not top → inert; before `init` it posts `ready` only to `D` and `r<own core>`; after, only to `init`'s origin; existing O-01 to O-21, SA-10, SA-11 green | §3.2, §10 | `hostile-app.spec.ts`; `node --test` |
| OT-18 | `[secure]` `a<core>/__bb/start`, a worker-built app document and the worker's new-tab page framed by `r<other core>` or `evil.test`, `/__bb/term` framed by `a<core>`, the shell framed by anyone → refused | §3.2 | `hostile.spec.ts` |
| OT-19 | Shell served only to `Sec-Fetch-Dest: document`, `Mode: navigate`; `iframe`, `empty`, absent → refusal page; its CSP `frame-src` is exactly its one `a` host; only the shell's own files under `/__lem/tab/` | §3.2, §3.3 | `internal/cp/serve` unit |
| OT-20 | A guest's third connection (Workspace, two tabs) → `limit_reached`; a guest's tab relays on his allowance; direct only honoured in a tab | §10 | probe |
| OT-21 | `[secure]` **binding**: a code minted by user X (script, X's cookie and state) opened in a second browser context, signed in as Y or not at all → `not_found`, no bar, the app sees nothing; Y sent to `r<X's core>` → Y's dashboard "Not found"; a code minted with a forged `#s=` into Y's tab → refused at Y's exchange | §4.2 | probe; `own-tab.spec.ts`, two contexts |
| OT-22 | `[secure]` presence: the owner's tab lists a guest attached to his shared terminal and app within the Workspace's bound; a guest's tab lists the owner and the other guests; the owner's Stop sharing from the tab closes the guest ≤ 5 s; a guest's tab cannot call the revoke route; another resource's share → `not_found` | §7.3 | probe; `own-tab.spec.ts` |
| OT-23 | `POST /v1/tabs` past 20 live codes per user or 10,000 in all → `429`; past the per-user rate → `429`; 65th tab session of a parent → the oldest ends, its connections revoked | §5.1 | `internal/cp` unit |
| OT-24 | `tab.opened` once per exchange, `tab.code_reused` on a replay or a state mismatch; no row holds a path, code or state | §14 | `internal/cp` unit |
| OT-25 | `Cookie` reaches the CP on `r` hosts' `/__lem/tab/` only; planted `a<core>/__lem/tab/me`, `r<core>/x/../__lem/tab/me` and `r<core>//__lem/tab/me` → stripped by nginx or refused by the CP | §5.2 | `scripts/bundle-test.sh` plant; `internal/cp` unit |
| OT-26 | Closing the tab ends its connections ≤ 300 s; a tab socket cannot extend or receive messages for a connection made by `D` or another tab session | §5.2 | probe |

## 17. Build sequence

| Step | What | After | Engine release | Security-relevant, independent review |
|---|---|---|---|---|
| 0 | **Measurements** M-1 to M-11 below, in a harness-only page in an own-tab profile of `frame-site.spec.ts` on Chromium, Firefox, WebKit; Safari (macOS) and iOS by hand (owner and operations) | — | No | — (measurement) |
| 1 | **Wire contract:** §12's messages, `init.path`, the parent and `targetOrigin` rules; vectors | 0 | No | With 2 and 3 |
| 2 | **Control plane:** `POST /v1/tabs` and `/v1/tabs/copy`, codes and states, migration 17, the tab API on `r` hosts with the raw-path gate, the shell document and headers, lease conditions, revocation with end reasons, presence and Stop sharing routes, audit, caps, site check, nginx map in both templates; behind a deployment switch, off | 1 | No | **Yes**: every route, with a hostile app, a second user and a grantee account |
| 3 | **Runtime:** the extra parent and `targetOrigin` in `lem-frame.js` and `clear.js`, `init.path` in `app-frame.js`, `frame-ancestors` in the CP and the worker (`reframe`, `newTabPage`) | 1 | No | **Yes**: frame admission |
| 4 | **Shell:** the dashboard's second entry: bar, panel and presence, connection driver on the tab API, interstitial, copy question and pushes, iOS viewport, sign-out clearing, bfcache | 2, 3 | No | **Yes**: copy, input, clipboard, names, arming |
| 5 | **Dashboard:** menu item and intent, `/tab/<label>` with the state and confirm, the downgrade call, Safari line, sign-out page line | 2 | No | **Yes**: the binding and arming |
| 6 | **End to end:** §16 on every lane, the mutations entries; then the switch on in production and removed | 2-5 | No | **Yes**: each test fails without its control |

**Measurements (step 0), each with its stop rule:**

| # | What | If it fails |
|---|---|---|
| M-1 | `a<core>` framed under a top-level `r<core>` of the same site uses the same storage as `a<core>` at top level (`localStorage`, IndexedDB, Cache, worker registration), not the Workspace's; it survives a browser restart, WebKit's `localStorage` included | Own tabs for apps give no motive on that engine: stop, and put the result to the owner. (A) is not a fallback (§3.1) |
| M-2 | The worker registers and controls there, in private and strict modes too (B-4, B-8 in this layout), Brave included | Apps in tabs show the same error the Workspace shows there |
| M-3 | With COOP `same-origin` on the shell, a popup opened by the cross-origin app frame has no opener | Accept as `D` today has the same popup; record the tabnab residual in §7.2 and §15 |
| M-4 | A frame without `allow-top-navigation` cannot traverse the tab's own history entries, nor navigate it through a popup | Accept: every entry is `/` (§6); record it |
| M-5 | `__Host-lem_tab` set from a fetch response lasts its `Max-Age` in Safari, including on a page landed with a fragment (link-decoration caps); the 7-day cap on script-writable storage of a site used only through tabs | Cap `Max-Age` to what holds, and say so in §8 |
| M-6 | iOS: the key bar, the keyboard and the visual viewport at top level; whether a Home Screen web app (storage of its own) could complete §4.1 | Terminal tabs on iOS wait for a fix; the Home Screen stays a bookmark |
| M-7 | `replaceState` before any request keeps the code, the state hash and a foreign path out of the session history entry on every engine | Stop: the §6 rule needs it |
| M-8 | A reload, back and forward, and a session restore of a tab load `/` | Stop: the §6 rule needs it |
| M-9 | Whether `Origin-Agent-Cluster: ?1` gives the shell and the app frame separate processes (informational) | The §7.2 residual stands as written |
| M-10 | The shell's `sessionStorage` survives the round trip through `app.lem.gg` in one tab, with COOP on both pages | A path from a link before sign-in is dropped: the front page |
| M-11 | A document reached by a cross-site navigation (`/__lem/tab/land`, and `/__lem/tab/start` back from `app.lem.gg`) sends a `Strict` cookie set by its own exchange on its next same-origin `fetch` and WebSocket, on WebKit and Safari; the `Lax` state cookie set at `/__lem/tab/start` comes back on the exchange | `location.replace('/')` after the exchange (§4.1 step 6); if the state cookie fails, stop |

## 18. Non-goals

Public access or any visitor (ADR-0011, postponed); top-level app documents (frame-busting,
OAuth to the app, COOP+COEP: still ADR-0003 §12's LATER "isolated top-level tab"); mirroring the
app's path into the address bar (§20 Q5); a web app manifest; Disconnect one person (not built
anywhere); a native app or browser extension; a tab for a resource the user cannot open in the
Workspace; own tabs on same-site deployments.

## 19. Alternatives rejected

| Alternative | Why not |
|---|---|
| Serve the owner's own frames same-site again (`*.u.lem.gg`), so Safari keeps their storage | Ruled out by the owner: the same-site position against the dashboard (session cookie on app requests, cookie eviction, process sharing) is not worth it |
| Move an app to the cross-site domain only once it is shared | One-way, signs every browser out of that app once, reloads its open tabs, and a larger build than this |
| Shape (A), the shell at `a<core>` (ADR-0011 §6.2 as is) | App script owns the shell: rewrites the bar, reads the permit, uses the tab session, navigates the tab; `a` hosts lose §6.1 (§3.1) |
| A code not bound to the browser (revision 1) | A bearer: anyone mints one for their own resource and puts it in a victim's browser under Lem's bar (review S1-1) |
| A separate Workspace flow (blank window, `POST`, set location) | Two paths to secure; the intent gives the Workspace the same path without a second click |
| Trusting `Sec-Fetch-Site: none` as the user's own choice | Mail and chat links arrive as `none` (§6) |
| A bounce `GET` that mints, trusting `Referer` from the label | `GET` with a side effect; `Referer` can be stripped; app script on the label can forge that provenance |
| Code in the query, or a form `POST` to the label host | Query: logs, `Referer`, history. Form: needs `D`'s `form-action` widened [V `serve.go:109-112`] and a cross-site `POST` accepted on label hosts |
| Re-bounce instead of a tab session | Navigates the app away for every new connection (§5.1) |
| Tab session in `localStorage` as a bearer token | Script-readable, and app script is same-site; the cookie is `HttpOnly` |
| A new close code for sign-out versus expiry | The end reason on `/__lem/tab/me` answers it without touching the signaling catalogue (§8) |
| A top-level clear hop through every tab origin at sign-out | §8 |
| A `presentation: tab` permit claim | The engine has no use for it; it would need an engine release |

## 20. Open questions for the owner

| # | Question | Recommended |
|---|---|---|
| Q1 | The tab's shell on the app's reserved `r<core>` label (B), not on `a<core>` (A)? | **Yes, (B)** (§3.1) |
| Q2 | ADR-0013 Q4: apply to list `lemhost.app` on the public suffix list? A listing makes `a` and `r` cross-site: own tabs for apps then turn off (terminals keep them). It buys separation of a hostile shared app from the guest's own apps (cookie eviction, processes) | **Do not apply while own tabs for apps are wanted**: Safari storage is what users asked for; the separation it buys is availability and side channels |
| Q3 | Terminal tabs: accept the shell on the terminal's own origin (§9: a compromised terminal frame owns its tab), or give the terminal shell an origin of its own with a third prefix (`t<core>`: a change to ADR-0003 §3's regex, the vectors and the certificate's coverage stays one wildcard)? | **Accept for this build**: a compromised terminal frame already has the owner's shell on that machine; revisit with ADR-0003 §12's runtime split |
| Q4 | Clear closed tabs' app data at sign-out with a top-level hop, to keep ADR-0003 §9.4's promise exactly? | **No**: clear at the next load, and say so on the sign-out page (§8) |
| Q5 | Deep links: interstitial for every non-`/` URL (this design), or no paths at all in the first build (front page only, paths and mirroring later)? | **Interstitial**; mirroring the path into the address bar later, with its own review |
| Q6 | Carry "Allowed" program copy into the owner's tabs, or ask in every new tab? | **Carry it**; downgrades reach open tabs, guests are always Off (§9) |
| Q7 | Self-hosted, frames same-site with the dashboard: own tabs off? | **Off** (§11) |
| Q8 | The bar's **Workspace**: a new tab, or this tab? | **A new tab**: this one keeps the app |
| Q9 | Does using a tab keep the dashboard session from idling out? | **No**: a tab-only user returns through the dashboard, and sees its machine notices (ADR-0007 §3.4), at least every 7 days |
| Q10 | Own tabs for guests at all, since a hostile owner's content then runs first-party on `lemhost.app` beside the guest's own tabs? | **Yes**: the bar marks it, the binding keeps it to accepted shares, and what it adds (cookie eviction, side channels) is ADR-0013 Q4's residual |
| Q11 | `__Host-lem_tab`'s `Max-Age` up to the parent's 30 days, on shared computers? | **Yes**: the motive is surviving a restart; the cookie is dead the moment its session is signed out |
| Q12 | Two sign-ins to the app (Workspace and tab) as accepted behaviour? | **Yes**, said in the menu (§13) |

## 21. Changes to earlier decisions

Each gets a one-line pointer where it lives now, and a dated amendment note when this ADR is
accepted.

| Where | Today | Becomes |
|---|---|---|
| ADR-0003 §5 "A frame does nothing at top level"; §6.1 | Label hosts refuse every top-level document | `a` hosts unchanged; `r` hosts serve the tab shell on deployments with own tabs (§3.2, §6) |
| ADR-0003 §4, §5 | A frame's only parent is `D` | `D`, or `r<own core>` at top level (§3.2); `init.path?` for apps |
| ADR-0003 §9.4 | Sign-out clears every recorded app origin | Plus tabs clear on `signed_out`, open or at their next load (§8) |
| ADR-0003 §12 | `r<core of an app>` reserved for the runtime split | Also the app's tab shell (§3) |
| ADR-0002 §10 | Lease tied to the session and the signaling socket that opened the connection | For a tab connection: the tab session, its parent and the tab socket (§5.2) |
| ADR-0011 §6.2 | The bootstrap design for publications | Its page design reused for own tabs on label hosts; publishing unchanged and postponed |
| ADR-0013 §7.1 | `Domain=lemhost.app` cookies "flood nothing that matters" | They can evict `__Host-lem_tab` cookies on `r` hosts (§7.2) |
| ADR-0013 Q4 | Apply for the listing now | Weighed against own tabs for apps (§20 Q2) |
| `deploy/nginx`, `e2e/config` | `Cookie` stripped on every label path | Passed on `r` hosts' `/__lem/tab/` only, by `map $host` (§5.2) |

## Appendix A. Response to review `adr-0014-own-tab-review.md`

| Finding | Disposition |
|---|---|
| S1-1 bearer code | **Fixed** (§4): state cookie on the `r` host, code bound to its hash, one path for every open, the intent for the Workspace; the bar always shows whose resource and the account (§7.1); OT-21 |
| S1-2 presence and consent | **Fixed** (§7.3): presence route and indicator, owner's Stop sharing route; OT-22. Disconnect stays unbuilt everywhere |
| S2-1 provenance laundering | **Fixed** (§6): no provenance at all; the tab's address is always `/`; M-7, M-8; OT-07 |
| S2-2 `none` is not the user's choice | **Fixed** (§6): agreed; every non-`/` URL gets the interstitial |
| S2-3 query, fragment, reserved paths | **Fixed** (§3.2, §6): query kept, fragment never, reserved prefixes refused; OT-09 |
| S2-4 double-clickjacking | **Fixed** (§6): ADR-0003 §7's arming on confirm, interstitial and Stop sharing; OT-08 |
| S2-5 terminal shell same-origin with xterm | **Fixed as stated residual** (§9, §15) and owner question §20 Q3 (a `t` prefix); §7.2 scoped to apps |
| S2-6 copy for guests and downgrades | **Fixed** (§9): guests stored `off`; downgrades pushed; OT-12 |
| S2-7 ending a tab session | **Fixed** (§5.3 rule); OT-03 |
| S2-8 4001 means both | **Fixed** (§8): the end reason from `/__lem/tab/me`, recorded before the socket closes; OT-14 |
| S2-9 PSL fallback is (A) | **Fixed** (§3.1, §20 Q2): a listing turns app tabs off; ADR-0013 §7.1 pointer added |
| S2-10 nginx and CP cookie gate | **Fixed** (§5.2): `map $host` in `location ^~ /__lem/tab/`, both templates, raw-path rule; OT-25 |
| S2-11 Strict cookie after cross-site arrival | **Fixed**: M-11 with its fallback; the state cookie is `Lax` |
| S2-12 tests that fail without their control | **Fixed** (§16): OT-07 to OT-09, OT-12, OT-19, OT-21 to OT-25; mutations entries; per-engine clipboard |
| S3-1 Spectre row | **Fixed** (§7.2) |
| S3-2 `targetOrigin` | **Fixed** (§3.2); OT-17 |
| S3-3 one cookie per host | **Fixed** (§5.1): one tab session per (parent, host) |
| S3-4 `newTabPage`, `reframe`, API headers | **Fixed** (§3.2, §5.2); OT-18, OT-05 |
| S3-5 shell's files only | **Fixed** (§3.2); OT-19 |
| S3-6 "seconds" for expiry | **Fixed** (§5.3): the sweep, ≤ 60 s, plus delivery |
| S3-7 clearing needs the cookie | **Fixed** (§8): the marker clears when the cookie is gone. `Priority=High` not taken: Chromium only, and the marker covers every engine |
| S3-8 partitions and cookies | **Fixed** (§8): `SameSite=None` cookies on Chromium, `clear`'s reach; OT-15's canaries |
| S3-9 stop rules, bfcache | **Fixed** (§17 table, §3.3) |
| S3-10 machine notices | **Fixed** (§5.1, §20 Q9): tab use does not keep the session alive; the confirm page shows the banner |
| S3-11 caps | **Fixed** (§5.1); OT-23 |
| S3-12 interstitial path | **Fixed** (§6): whole, percent-encoded, wrapped |
| S3-13 YAGNI | **Partly taken**: the provenance stamp and the manifest are gone; the interstitial stays as the one gate for deep links, and "no paths at all" is §20 Q5 |
