# ADR-0014: Resources in their own tab

- **Status:** **Accepted** 2026-12-07 (revision 5): the owner ruled on every question as
  recommended (§20). The build is gated on step 0's measurements, M-1 first (§17). Revisions 2 to 5
  answer the review `adr-0014-own-tab-review.md` and its verifications of revisions 2 to 4;
  Appendix A has the disposition of every finding. **Built (amended 2026-12-10):** own tabs
  shipped in 0.1.10 (2026-12-10), §17 steps 0 to 5 with the end-to-end suite, behind the
  deployment switch `LEM_OWN_TABS` (off by default); the switch is not yet removed (step 6).
  *Amended 2026-12-09:* the hosted frame domain, and so every `t`, `a` and `r` host below, is
  `lemhosted.app`: production's frames and own tabs moved there from `lemhost.app` on 2026-12-09
  ([`frame-domain.md`](../operations/frame-domain.md)), and `lemhost.app` is retired and kept
  registered. Mentions of the domain are updated in place, except the owner's ruling D2 (§20),
  which keeps the name it was made with.
- **Date:** 2026-12-07 · **Deciders:** project owner
- **Number:** ADR-0009 is the post-quantum draft (PR #169), ADR-0013 sharing apps; 0014 is the next
  free number.
- **Scope:** an app or a terminal, the user's own or shared with them, opened **in its own tab**: a
  top-level browser tab on the frame domain (hosted: `*.lemhosted.app`), signed in, private to the
  people who may open the resource today. Nothing public: publishing (ADR-0011) stays postponed,
  and this ADR neither enables, depends on nor brings forward any part of it (§2 item 11).
  *Amended 2026-12-08:* ADR-0011 is withdrawn, so publishing is not planned at all; own tabs and
  sharing (ADR-0010, ADR-0013) cover the need. The page design this ADR reuses from ADR-0011 §6.2
  is this ADR's own from here on.
- **Depends on:** ADR-0002 §4 (sessions), §9 (connect), §10 (lease and revocation); ADR-0003 §3
  (labels), §4 (topology, sandbox), §5 (messages), §6 (worker rules), §7 (residuals, program copy
  and its arming rules), §9.4 (sign-out); ADR-0007 (re-authentication only at `cp_origin`; §3.4's
  machine notices); ADR-0010 §2 items 5-6 (presence and consent), §6.4, §6.5; ADR-0011 §6.2-§6.4
  (the publication bootstrap, whose page design is reused); ADR-0013 §7.1 (cross-site gate, guest
  label, measured WebKit storage), §8 (limits), §9.1 (presence for apps).

Evidence marks: **[V path:line]** read in this tree at `d9b2c79`; **[to measure]** a browser
behaviour this repository has not measured, each one a step-0 measurement in §17 (M-n) with what
happens if it fails. The (Q1) to (Q9) in headings are the questions of the design brief; the
owner's decisions are §20's D1 to D11.

## 1. Context

**The motive.** WebKit keeps a cross-site frame's `localStorage` for one browser session only
(ADR-0013 §7.1, measured; the harness asserts it, [V `e2e/tests/specs/frame-site.spec.ts:185`]).
Since the frames moved to a domain of their own (`lemhost.app` on 2026-12-07, `lemhosted.app` since
2026-12-09), cross-site with `app.lem.gg`, an app that keeps its login in
`localStorage` (a media server, say) signs its user out at every Safari restart, in the Workspace.
At top level the same storage is first-party and persists.

**What exists.**

- **Topology.** The dashboard `D` frames each resource on its own origin: `a<core>` for an app
  (connection frame at `/__bb/start`, content frame on the same origin, worker and jar), `r<core>`
  for a terminal (`/__bb/term`) (ADR-0003 §3, §4). `D` holds the session cookie, the signaling
  socket, every permit and the host key; the frame holds the certificate and the
  RTCPeerConnection, and acts only on `D`'s messages [V `internal/control/web/lem-frame.js:16-54`].
  No frame's sandbox has `allow-top-navigation`
  [V `web/dashboard/src/runtime/frame-host.ts:30-33`].
- **Labels.** The Host grammar is `^[ar][a-z2-7]{20}\.<suffix>$` (ADR-0003 §3), in the CP
  [V `internal/cp/config/config.go:1000-1002`] and in `protocol.IsOriginHost`
  [V `internal/protocol/origin.go:87-99`], which only the CP calls (`internal/cp/server/server.go`;
  no engine package uses it). The engine computes only an app's own `a<core>`, from the lease
  [V `internal/engine/resources/origin.go:46-71`].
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
  [V `internal/cp/config/config.go:75-76`], swept every minute [V `server.go:275-276`]; sign-out
  revokes it in one transaction [V `internal/cp/store/store.go:628-640`]. Cookie routes refuse
  `Sec-Fetch-Site` other than `same-origin`/`none`, require the exact `Origin` on non-`GET` and
  upgrades, and bind the page's user (`Lem-User`) [V `server.go:503-516`, `:569-584`]. These are
  CSRF controls: a non-browser client sets any header it likes.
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
- **ADR-0011 §6.2** designs a top-level bootstrap for publications on `lemhosted.app`: Lem's page at
  top level holds the connection and frames the app on the same origin. It is not built.

## 2. Decision (summary)

1. **Where the tab lives (Q1).** On a third label kind, `t<core>`: the **tab shell**, Lem's page at
   top level, for the resource whose core it is. It holds the bar and everything `D` holds today,
   and frames the resource's `a<core>` (app) or `r<core>` (terminal) exactly as `D` does. `t` is
   same-site with `a` and `r` on `lemhosted.app`, so an app's storage under the shell is its
   first-party storage [to measure, M-1]; and every frame, terminals included, is cross-origin with
   the shell. `a` and `r` hosts are unchanged: they still refuse every top-level document (§3).
2. **The tab is bound to a key, not a cookie (Q1, Q2).** The shell keeps a non-extractable signing
   key, a new one for every open, in `t<core>`'s own IndexedDB, which no other origin can read or
   write. Every open, from the Workspace or a bookmark, takes one path through the signed-in
   dashboard, and the code it mints is bound to that key and to a per-open secret only that tab
   holds. Everything that creates or extends access in the resulting **tab session** (a connection,
   the signaling socket, Stop sharing) needs a fresh signature by the key over a value the CP issued
   once; short tokens serve reads only. No cookie is set or read on any label host (§4, §5).
3. **Navigations into a tab (Q3).** The tab's own address is always `/`. Any other path, query or
   fragment is removed at once and shown on Lem's "Open this page?" interstitial; nothing reaches the
   app until an armed click, with two named exceptions (§6). `POST` never.
4. **The Lem bar (Q4).** Always says whose resource it is (no mark on the user's own, as in the
   Workspace; **Shared with you** and the owner's name on a share) and which Lem account is signed in. It is drawn on an origin no frame shares (§7).
5. **Presence and consent kept.** The bar shows who is connected to a shared resource and gives the
   owner **Stop sharing** (§7.3).
6. **Storage and sign-out (Q5).** Tab and Workspace are separately signed in to the app. A tab that
   learns its session was **signed out** clears the app's tab storage, open or at its next load;
   one whose session **expired**, idle or absolute, keeps it (§8).
7. **Terminals (Q6).** The terminal frame stays on `r<core>`, unchanged; no URL becomes input;
   clipboard stays write-only; guests are always Off; a downgrade on the machine's page reaches
   open tabs (§9).
8. **Unchanged (Q7).** Workspace frames, `a` and `r` hosts, cookies on label hosts, the app-sharing
   gate, direct only, relay metering, audit (plus two new events), the admin dashboard (§10).
9. **Same-site deployments (Q8):** off (§11).
10. **Engine (Q9):** no change, no release, no control version (§12).
11. **Publishing stays postponed.** The shell reuses ADR-0011 §6.2's page design (Lem at top level,
    the app framed, a code in the fragment) on `lemhosted.app` label hosts only. It serves nobody
    without a Lem session in that same browser and access to that resource (§4), adds nothing to
    `lemhosted.app`, no visitor permit, no public route, no edge, and ADR-0011's build order
    (ADR-0011 §20) is unchanged.
    *Amended 2026-12-08:* publishing is withdrawn (ADR-0011), not postponed; the rest of the
    item holds.

## 3. Where the tab lives

```
App, in its own tab
tab https://t<core>.lemhosted.app/                  T   tab shell: bar, key, tab session, signaling,
│                                                       permits, HP check (D's role); Lem code only
└─ iframe https://a<core>.lemhosted.app/__bb/start  A   connection frame, unchanged
   └─ iframe https://a<core>.lemhosted.app/<path>   A   content frame, unchanged; worker and jar

Terminal, in its own tab
tab https://t<core>.lemhosted.app/                  T   tab shell
└─ iframe https://r<core>.lemhosted.app/__bb/term   R_t terminal frame, unchanged
```

`core` is the one of ADR-0003 §3, the viewing user's: a guest's tab is on the guest's labels. The
grammar becomes `^[art][a-z2-7]{20}\.<suffix>$`; `t<core>` exists for every resource and is never a
frame origin.

### 3.1 Shapes compared

| | **(A)** shell at `a<core>`, app in a same-origin frame (ADR-0011 §6.2) | **(B1)** shell at `r<core of the app>` (revision 2) | **(B2)** shell at `t<core>` (chosen) |
|---|---|---|---|
| App storage | First-party | First-party while same-site [M-1] | First-party while same-site [M-1] |
| App script vs the bar | Same origin: owns the shell | Cross-origin | Cross-origin |
| Terminal frame vs the bar | — | Same origin (`r<core>` is the terminal's): a compromised terminal frame owns the tab | Cross-origin |
| ADR-0003 §6.1 | Changes for `a` hosts | Changes for `r` hosts | Unchanged for `a` and `r`; `t` hosts serve only the shell |
| ADR-0003 §12's reserved `r<core of an app>` | Free | Used | Free |
| Label grammar | Unchanged | Unchanged | One more prefix, CP-side only (§12) |
| PSL listing of `lemhosted.app` | Unaffected | App storage partitioned again | App storage partitioned again |

**Decision: (B2).** It keeps every frame rule and the whole of ADR-0003 §6.1 for `a` and `r` hosts,
keeps both app script and terminal output out of the shell, and reuses the topology `D` already
drives. (A) is **not** a fallback: it gives app script the shell. So a listing of `lemhosted.app`
turns own tabs **off for apps** (terminal tabs keep working: their frame holds nothing that needs
first-party storage), unless a new design is reviewed (§20 D2).

### 3.2 What changes in the runtime

- **One more parent.** A resource frame (connection frame, terminal frame, `clear` page) accepts
  its parent at `D`'s origin, as today, **or** at `https://t<own core>.<suffix>[:port]`, its own
  core with the prefix swapped to `t`, computed from its own host, never from a message. Still only
  from `window.parent`, only when the parent is the top window, still with the `init`
  recomputation.
- **Where it posts.** Before `init`, `ready` goes to each of the two admitted origins with that
  exact `targetOrigin` (a window of the other origin receives nothing). From the accepted `init`
  on, every message goes only to the origin `init` came from; `clear.js` answers only the origin
  its `clear` came from. Today both post to `CP_ORIGIN` [V `lem-frame.js:138`, `clear.js:101`].
- **`init.path?`** (apps only): the content frame's first path and optional query, which the shell
  sends only after the interstitial's click (§6). ADR-0003 §5's path rules (starts with `/`, not
  `//`, no CR, LF or whitespace), no fragment, at most 2 KiB, and never under `/__bb`,
  `/__bitbang__/` or `/__lem/`: the schema refuses those. Absent: `/`. A terminal's `init` has no
  `path` (the schema refuses it).
- **`frame-ancestors`** add `https://t<own core>.<suffix>[:port]` on `/__bb/start`, `/__bb/clear`
  and `/__bb/term` (the CP), and on every document the worker builds: app documents (`reframe`) and
  its "open in a new tab" page (`newTabPage`) [V `label-sw.js:810`, `:895`].
- **`t` hosts** serve the shell to a top-level document (`Sec-Fetch-Dest: document`,
  `Sec-Fetch-Mode: navigate`) on any path, the shell's own files and only those (its build closure,
  as `roleFiles` lists files today) under `/__lem/tab/`, and the tab API (§5.2). Nothing under
  `/__bb/` or `/__bitbang__/`, no runtime file, no worker. A document request with
  `Sec-Fetch-Dest` `iframe`, `empty` or absent gets the refusal page. `a` and `r` hosts serve none
  of it.

### 3.3 The shell document

- Built from the dashboard's code as a second entry (`tab.html`): it reuses the dashboard's
  connection driver (permit, signaling, HP check, reconnect cap, relay fallback), frame host,
  program-copy and presence logic, with its API pointed at the tab session; no second copy of that
  code. Tailwind and the UI kit, as the dashboard.
- Headers: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';
  img-src 'self' data:; connect-src 'self' wss://<own host>; frame-src <the one a or r host,
  exactly>; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  `Cross-Origin-Opener-Policy: same-origin`; `Cross-Origin-Resource-Policy: same-origin`;
  `Permissions-Policy` as `D`'s [V `serve.go:371-379`] plus `clipboard-read=()`;
  `Referrer-Policy: no-referrer`; `Origin-Agent-Cluster: ?1`; `Cache-Control: no-store`;
  `X-Robots-Tag: noindex`. No web app manifest.
- **bfcache.** On `pageshow` with `persisted`, the shell asks for a read token again (§5.2) before showing
  anything, so a page restored after sign-out shows the signed-out state.

## 4. Opening a tab (Q1)

### 4.1 The key

- **A key per open.** Each open (§4.2) generates an ECDSA P-256 key pair with `extractable: false`
  and keeps the `CryptoKey` in the shell's own IndexedDB (`lem-tab`). Script on that origin can sign
  with it but never export the private key; no other origin, same-site or not, can read, write or
  replace that database. Only Lem's shell runs on `t` hosts (§3.2).
- **The current key.** When an exchange succeeds, the shell makes that open's key the origin's
  **current** record, `{key, since}`, and deletes the one before; the CP re-keys the tab session to
  it (§5.1). The exchange and this write hold the Web Lock `lem-tab-exchange` exclusively; every
  tab holds it shared while it reads the current key, signs and sends. So an exchange never runs
  between another tab's read and its request. A window closed between the CP's success and the
  write leaves a superseded key as current, which the CP answers `rekeyed` (§5.2) and the shell
  handles without clearing (§8). Without `navigator.locks` (Chromium 69, Firefox 96, Safari 15.4,
  secure contexts) the shell refuses to open rather than run unlocked.
- **What a key opened ends with it.** The CP records the `jkt` on every tab socket and connection.
  A re-key closes the sockets and revokes the connections opened with any earlier key (§5.3); the
  user's tabs reconnect with the current key, a pause of a second or two. So a key, and everything
  it opened, works only until the next open in that browser, and never past its parent session: a
  new parent session needs a new open, which makes a new key.
- `jkt` is the key's RFC 7638 thumbprint (SHA-256, base64url). Signatures are ECDSA P-256 with
  SHA-256 in the IEEE P1363 form WebCrypto produces (`r‖s`, 64 bytes); the CP refuses DER and any
  other length. Signed strings are UTF-8, fields joined by LF, no trailing LF.
- The key authorises nothing by itself: it is registered to a tab session by an open (§4.2), and a
  session ends as §5.3 says whatever the key.
- **Key gone** (the user cleared site data, Safari's cap on script-writable storage, a private
  window closed [to measure, M-5]): the current record goes with it, since both are in `lem-tab`.
  The next load finds neither and simply opens again (§4.2), one round trip through the dashboard,
  with the confirm click unless it came from the Workspace. It clears nothing: the app's own data on
  `a<core>` is not touched by losing the key (an eviction of the whole site may have taken it too,
  which is the motive's own limit, M-5).

### 4.2 One way in, for every open

1. **Start.** Any load of a `t` host without a live tab session (§5.2) starts an open:
   - the Workspace's "Open in its own tab" first writes an **intent** in `D`'s `localStorage`
     (`lem.tab.intent.v1.<w>`: the label, the user and the time, and `move` when it moves a pane,
     §13; `w` 16 random bytes; single use; 60 s), then
     calls `window.open('https://t<core>…/__lem/tab/start#w=<w>', '_blank', 'noopener')` in the
     click;
   - a bookmark, a typed address, history or a link loads the shell at whatever path, which keeps
     that path for the interstitial (§6).
2. **Per-open secret and key.** The shell generates the open's key (§4.1), draws an open ID `i` (16
   random bytes) and a secret `o` (32 random bytes), and stores `{key, o, path, time}` under `i` in
   `lem-tab` (at most 16 pending opens, each removed when used or after 300 s). The **binding** is
   `b = base64url(SHA-256(o ‖ jkt))`.
3. **To the dashboard.** `location.replace('https://app.lem.gg/tab/<label>#i=<i>&b=<b>[&w=<w>]')`,
   `<label>` its own host's first label.
4. **The dashboard decides.** `/tab/<label>` is a dashboard page, a `GET` with no side effect. It
   reads and removes the fragment (`replaceState`), then, in this order:
   - signed out: the normal sign-in with `return_to=/tab/<label>` [V
     `internal/cp/auth/returnto.go:24-33`]; the fragment does not survive it;
   - `<label>` not exactly `t[a-z2-7]{20}`, or not the `t` label of one of the user's own resources
     or active shares (computed as for frames): "Not found", and nothing else: **no redirect**;
   - no `b`, `i` (after a sign-in): `location.replace` to that label's `/__lem/tab/start`, which
     starts a fresh open (step 1) and reuses the newest pending record's path;
   - `w` names a fresh intent for this label in `D`'s `localStorage`: consumed, and on to step 5;
     any `w` found is removed whatever the outcome;
   - otherwise Lem's confirm page: "Open *grafana* on *nas* in its own tab?" with the same whose
     mark as the bar (none on the user's own, or **Shared with you** and "shared by *Alice*"), **Open** and
     **Cancel**, armed as §6 says. Like every dashboard page it shows the machine-notices banner
     (ADR-0007 §3.4).
5. **Mint.** `D` sends `POST /v1/tabs {user_id, machine_id, resource, share_id?, copy?, binding}`,
   `binding` being `b`: a cookie route, so `Sec-Fetch-Site`, exact `Origin`, live session and
   `Lem-User` apply. The CP authorises exactly as `POST /v1/connections`: the machine's owner, or
   the grantee of an active, unexpired share of that resource (an app share only where
   `app_sharing` is on); anything else is the uniform `not_found`. It mints a **code**: 32 random
   bytes, hashed in memory, bound to (session `sid`, user, machine, resource, share, the `t` host,
   `b`), valid **60 s**, single use. It answers `201 {url}`, `url =
   https://t<core>.<suffix>[:port]/__lem/tab/land#i=<i>&c=<code>`, built from those IDs and the `i`
   `D` was given. `D` calls `location.replace(url)`.
6. **Exchange.** The shell at `/__lem/tab/land` reads the fragment, removes it
   (`history.replaceState(null, '', '/')`), takes and deletes the record of `i`, and sends
   `POST /__lem/tab/session {code, o, jwk, sig}` to its own host: `jwk` the public key, `sig` the
   key's signature over `lem-tab/1 session` LF `<own origin>` LF `base64url(SHA-256(code))`. The CP
   requires: `Host` the code's `t` host; `Origin` exactly that origin; `Sec-Fetch-Site:
   same-origin`; the code known, unexpired, unspent; `SHA-256(o ‖ thumbprint(jwk)) = b`; `sig`
   valid under `jwk`; its session live, its user active, the access still valid. Any failure is the
   uniform `not_found`, spends the code and is audited (§14). On success it spends the code, creates
   the tab session for (parent `sid`, host) or re-keys it to this `jkt` (§5.1), and answers a read
   token (§5.2); the shell then makes the key current (§4.1). The code is single use and covered by
   the signature, so the request cannot be replayed.
7. **No record for `i`:** the shell still sends `POST /__lem/tab/session {code}` with no proof,
   before it shows anything, so the CP spends the code (audited `no_record`); a code that reaches a
   window which did not start its open is dead at once, not after 60 s. Then, as after a refused
   exchange: "This link was already used or has expired" and **Open again** (step 1).

*Implementation note (2026-12-11), WebKit bug 327297:* the bounces of steps 3 to 5 (the shell to
`/tab/<label>`, the dashboard to the land or start page) switch browsing context groups: COOP is
on both sides. WebKit sometimes never commits such a navigation and reports nothing: the server
answers, and the old page stays with its timers running. It was seen on WebKit's Linux ports,
more often under CPU load, and is the cause of the runtime harness's WebKit flake (PR #314). Safari
is untested. Both bounces go through `replaceUntilGone` (`web/dashboard/src/lib/replace.ts`):
- The same `location.replace` is asked for again at 6, 18 and 42 s, while the page is still at the
  address it was called from.
- One chain at a time. It stops on `pagehide`.
- At 60 s (the code's life) the page says it could not open the tab: the dashboard with **Try
  again**, the shell with **Open again**.

Asking again spends nothing, because each address is a GET with no side effect and the code is
spent only by step 6's exchange. Remove the workaround when WebKit fixes the bug.

Known limit, not covered: the dashboard's other cross-group navigations stall the same way. These
are the sign-in provider links (`App.tsx`), `leavePage` (`lib/sharing.ts`) and the sign-in redirect
chain.

### 4.3 What the binding stops

- **An attacker's code in a victim's browser.** Mallory can mint codes for her own resources with a
  script (CSRF controls do not stop a non-browser client). Each is bound to an `o` and a key that
  exist only in her browser. The victim's shell has no record for her `i`, and its key is not hers:
  no tab session, no bar, no request to her app.
- **Cookie tossing.** No Lem credential on a label host is a cookie: nginx strips `Cookie` there, as
  today, and the CP reads none. A hostile app on another `lemhosted.app` label can set
  `Domain=lemhosted.app` cookies, nameless ones or `__Host-` look-alikes on an engine with a prefix
  bypass [M-10, informational]; they reach nothing of Lem's. It cannot write `t<core>`'s IndexedDB,
  where the key and the per-open secrets are.
- **Sending a victim to Mallory's label.** `t<mallory core>` starts an open; the victim's dashboard
  finds no such label for the victim: "Not found", no redirect. Someone not signed in to Lem reaches
  the sign-in page and nothing else. So no Lem-hosted content reaches a browser without a Lem session
  and access.
- **A forged `#b=` or `#i=` on the dashboard page.** After the victim's armed **Open** on a confirm
  page for their own resource, it makes the victim's dashboard mint a code bound to the forger's
  `b` into the victim's own window. That window has no record of the forged `i`, so it burns the
  code at once (§4.2 step 7). Only someone who reads the victim's address bar between the landing
  and the burn (or within 60 s, if the page never runs) and holds the forger's `o` and key could use
  it; §15 keeps that as a residual.
- **The intent.** Only `D`'s chrome writes it, under a `w` that exists only in `D`'s storage and the
  URL of the window it opened. A site that opens `t<victim label>/__lem/tab/start` during the 60 s
  has no `w`: it gets the confirm page, and the user's own open is unaffected.
- **Concurrent opens.** Each open has its own `i`, `o`, key and record; nothing per host is shared
  or overwritten. Two clicks, a bookmark during a Workspace open, or a hostile popup to the start
  page each complete or fail on their own; succeeding exchanges re-key the same tab session one at a
  time, under the Web Lock (§4.1).

### 4.4 Why this shape

- **No `GET` mints.** The CP's rule that `GET` routes have no side effect beyond starting a sign-in
  [V `internal/cp/server/server.go:30`] holds.
- **No open redirect.** The caller names a resource by IDs (or a `t` label `D` resolves); the CP
  builds scheme, host, port and path. There is no return URL to choose.
- **Fragments, not queries.** A fragment reaches no server, log or `Referer`, the leaks ADR-0011
  §6.4 names. Both pages remove it before any other request and send `Referrer-Policy: no-referrer`.
  Nothing in it is a credential on its own: `b` and `i` are useless without `o` and the key, and the
  code without both; a code that lands where no open started is burnt (§4.2 step 7).
- **Credentials only at `app.lem.gg`.** The shell never shows a sign-in or re-authentication form;
  its signed-out state is a link that starts an open (ADR-0007; ADR-0003 §7).
- **One path.** The Workspace and a bookmark differ only in whether the confirm click was already
  made in `D`'s chrome (the intent).

## 5. The tab session (Q2)

### 5.1 What it is

- A row `tab_sessions` (migration 17): ID, parent `sid`, user, machine, resource, share, host,
  the current `jkt` and public key, the terminal's copy mode, created, last used, ended and why;
  and every `jkt` it has held before, kept as long as the row. One per (parent `sid`, host): a later
  exchange under the same parent re-keys it to the new open's key; an earlier key then gets only
  `rekeyed` (no token, no power), and what it opened is closed (§4.1). A new parent session gets a
  new row. Two tabs of one resource in one browser share the row, as they share the current key.
- At most 64 live rows per parent session (the least recently used ends). Ended rows are kept, holding no
  secret, **30 days after they end**, so a tab loaded later still learns why (§8).
- **Bounded by its parent:** valid only while the parent session is live (revoked, idle and
  absolute expiry checked at the call, not only by the sweep), its user active and, for a guest, its
  share active and unexpired. Checked at every token, every tab API call and every lease extension.
  Using a tab does **not** touch the parent session's idle timer (§20 D9): a user who lives in tabs
  comes back through `D`, and its machine notices, at least every 7 days.
- **No cookie.** The current key is the only lasting credential; it never leaves the browser and
  lasts no longer than the next open or the parent session.

**Why not a re-bounce for every connection.** A connection's permit is single use and its lease is
extended by the CP; a tab open for hours needs a credential for a **new** connection (a network
change, a host close, a CP restart) and for its own signaling socket. A bounce would navigate the
tab away from the app each time.

### 5.2 Signatures, tokens and the tab API (on `t` hosts, Lem code only)

**Rule.** Whatever creates or extends access (the exchange, a connection, the signaling socket,
Stop sharing) needs a **fresh signature by the current key** over a value the CP issued once. A
**read token** serves reads only (`me`, `presence`); it can create nothing.

- **Nonce, stateless.** `POST /__lem/tab/nonce` → `{nonce}`: 16 random bytes, the issue time and
  `HMAC-SHA-256(k, host ‖ time ‖ random)`, `k` a CP secret drawn at start. It is valid 60 s at the
  host it names. The CP keeps nothing when it issues one; it records a nonce in a spent set only
  when one is presented, until it would expire, and only one it issued (MAC and time checked
  first). So nothing per host can be filled: the limits are the per-network and per-address rates
  and the spent set's share per network (below). A socket's nonce is the one exception: the CP sends it on that
  socket and accepts only that nonce there.
- **Signed strings**, each `lem-tab/1 <purpose>` LF `<own origin>` LF `<nonce or code hash>` and
  the purpose's own fields:
  - `session`: `base64url(SHA-256(code))` (the code is single use, so no nonce);
  - `token`: the nonce;
  - `connect`: the nonce, `fp_b`, `transport`, and `replaces` after them when the request names
    one (the attempt it replaces, `connection.create.request`'s; added 2026-12-08);
  - `socket`: the nonce the socket's first frame carried;
  - `revoke`: the nonce, `share_id`.
  Each names its purpose, its origin and a single-use value, so no signature can be replayed, used
  for another purpose or used at another host.
- **Read token.** `POST /__lem/tab/token {nonce, jkt, sig}`: the CP finds the row by (host, `jkt`),
  checks `sig` and the nonce, and answers `{token, expires_in}`, or the ended state and why
  (`signed_out`, `expired`, `share_ended`, `gone`), or `rekeyed` for a key the row held before, or
  `not_found` for a key no row has held. A token is 32 random bytes,
  hashed in CP memory, bound to one tab session, valid **300 s**, kept in the shell's memory only,
  sent as `Authorization: LemTab <token>`. A stolen token reads the bar's names and presence for at
  most 300 s.
- **The socket.** After the upgrade the CP's first frame is `tab.challenge {nonce}`; the shell must
  answer `tab.auth {jkt, sig}` (purpose `socket`) within 5 s, else the socket closes 4002 and
  nothing was sent. The socket then belongs to that tab session and that key, and ends with either
  (§5.3), like every connection it opened. It carries no authority a later message could add to.
- **Checks before any signature is verified.** The CP:
  - validates every signed field's syntax first: `fp_b` and `share_id` in their formats,
    `transport` from its enum, no field containing LF;
  - builds the origin line from the request's `Host`, never from the body;
  - takes a `jwk` only with `kty: EC`, `crv: P-256`, a point on the curve and no private member,
    and computes the RFC 7638 thumbprint itself;
  - spends a nonce on any attempt, whether or not the signature verifies;
  - answers the `{code}`-only burn the same whether or not the code existed, and audits
    `no_record` only for a code that existed.
- A CP restart forgets tokens, the spent set and `k`; nonces issued before it are refused, and the
  shell asks again.

| Route | Does | Requires |
|---|---|---|
| `POST /__lem/tab/nonce` | A nonce | Same-origin checks; caps (below) |
| `POST /__lem/tab/session` | The exchange (§4.2 step 6); answers a read token. With `{code}` alone: spends the code (§4.2 step 7) | Code, `o`, signature `session` |
| `POST /__lem/tab/token` | A read token, or why the session ended | Signature `token` |
| `GET /__lem/tab/me` | What `D` would put in `init` (IDs; an app's `upstream`; the owner's engine version, from which the shell derives a terminal's `scroll` with the dashboard's own table, so that table stays in one place), the bar's names (resource, machine alias, owner's name for a share), the signed-in account's name, `owner_id` (the signed-in user's own ID in the owner's tab, the share's owner in a guest's, as the Workspace's guest view has it), role, `held`, the copy mode | Read token |
| `GET /__lem/tab/presence` | `presence.response` for this one resource, **filtered in the CP**: for the owner, the rows of `GET /v1/machines/{id}/presence` for this resource only, plus `shares`, the resource's active shares (`id`, `grantee_id`, `grantee_name`, `role`, `state`; at most 500, the first by ID), as the Workspace's owner view filters its sharing list, while sharing is on; for a guest, as `GET /v1/shared/{share_id}/presence`, never with `shares` | Read token |
| `POST /__lem/tab/connections` | `connection.create` for the session's one resource: the body is `{fp_b, transport, replaces?, nonce, jkt, sig}`, the rest comes from the tab session; the same CP code path and checks as `POST /v1/connections` | Signature `connect`, exact `Origin` |
| `GET /__lem/tab/signaling` | The signaling socket: connection messages and heartbeat for connections made under this tab session only, and `tab.copy` (§9) | Exact `Origin`; then signature `socket` |
| `POST /__lem/tab/shares/{share_id}/revoke` | The owner's **Stop sharing** for a share of this resource, as `POST /v1/shares/{share_id}/revoke`; anything else `not_found` | Owner's tab session, signature `revoke`, exact `Origin` |

- **Caps**, none of which an anonymous party who knows a label can use against that tab, and none
  of which one party can fill for everyone:
  - **Rates.** The nonce route and every signed route: 120 requests a minute per client address
    (per `/64` for IPv6, from `X-Real-IP` [V `deploy/nginx/lem-proxy.inc:14`]) and 600 per wider
    network (`/24`, `/48`). An address at its own rate is refused before anything is charged, so
    one address cannot spend its network's budget; then the network is charged, then the address.
    Counted are only requests that passed the `Sec-Fetch-Site` and `Origin` checks, and exchanges
    naming a code that exists, so another site's page cannot spend a visitor's budget. Each table
    holds 100,000 keys: with the address table full the network's rate alone decides; with the
    network table full, the networks it does not hold share 6,000 a minute, which one of them can
    spend (filling the table takes 100,000 networks live at once). A `429` by a network's rate
    carries `scope: network`, and the shell says "Too many requests from your network" where it can
    read the answer (a `fetch`; a refused socket upgrade shows the page no status).
  - **Spent set.** Only nonces the CP issued enter it, at most 600 per wider network (a network at
    its own rate holds 300 at most); past that, that network's nonces are `409` until its own
    expire. 500,000 in all bounds memory: filling it takes some 1,700 networks at their full rate.
  - **Sockets awaiting `tab.auth`:** 4 per client address and 16 per wider network (`429`), 4,096
    in all (`503`); a tab session holds 8 sockets, a sign-in's tab sessions 64 together.
  - **Reads** (`me`, `presence`): 240 a minute per tab session, checked first, so that minting
    tokens does not multiply them, and 60 per read token. The shell asks each window its own token
    and reads `presence` every 2 s while shown (30 a minute) and `me` at load and after a refresh.
  - **Tokens and codes.** Read tokens at most 4 live per tab session (a fifth replaces the oldest);
    codes at most 20 per user remembered at once, spent and expired ones included (minting needs
    the user's dashboard session); 100,000 codes in all bound memory. A code's exchange refusals
    are audited twice at most: its first refusal, and `spent` once.
  - Past a cap: `429` for that network, address, user, tab session or token only. The tab API's
    `429`s, and the socket's `503`, carry `Retry-After` (60 s for a rate, 5 s for sockets awaiting
    `tab.auth`). The shell reconnects its socket with jittered backoff spread over several seconds,
    and asks for a nonce only when it is about to sign, never ahead.
- **Every route** refuses `Sec-Fetch-Site` other than `same-origin` (absent included, but for the
  socket's upgrade: a browser need not send it on a WebSocket handshake, as the dashboard's own
  socket allows; there the exact `Origin` and the `tab.auth` signature gate it, and any other value
  is refused), a missing or different `Origin` on non-`GET` and upgrades, any host but a `t` host, and a token or key of
  another tab session or host. No CORS headers are sent. With no ambient credential there is
  nothing to forge from another page; these checks are a second layer. **The CP reads no cookie on
  any label host**, whatever reaches it (the harness edge passes `Cookie`; the deployed edge strips
  it). Responses carry the API headers (`no-store`, `nosniff`, `Cross-Origin-Resource-Policy:
  same-origin`, `Referrer-Policy: no-referrer`), which today only the public host gets
  [V `server.go:428-436`]. Rate limits as the dashboard's routes, besides the caps above.
- **nginx: no change.** `Cookie` stays stripped on every label host [V `lem.conf.template:203`];
  the `Authorization` header and the socket pass through the existing proxy settings.
- **Leases.** ADR-0002 §10's conditions, read for a tab connection: its user active, its **tab
  session and parent session** valid, and **the tab signaling socket that opened it** connected. A
  closed tab therefore ends its connections within 300 s, as a closed dashboard tab does.

### 5.3 What ends it

**Rule:** ending a tab session, for any reason, revokes its tokens, sends `policy.revoke{permit_ids}`
for every connection opened under it and closes its sockets, at once; it never only stops
extending.

| Event | Recorded as | What happens | Bound |
|---|---|---|---|
| Sign out, sign out everywhere, user disabled | `signed_out`, in the same transaction that revokes the parent [V `store.go:628-640`] | Parent's connections revoked (ADR-0002 §10); tab sessions' too; tab sockets closed 4001 | Seconds |
| Session idle or absolute expiry | `expired` | As sign-out; a call before the sweep already sees the expiry | ≤ 60 s sweep plus delivery |
| Stop sharing, leave, block, takedown | `share_ended` | `policy.revoke{grants}` closes every lease under the grant (ADR-0013 §9.2) | Seconds |
| Share expiry | `share_ended` | Engine timer; the row at its next check | At `not_after` |
| Machine removed, resource deleted | `gone` | As today | Seconds |
| A newer row for the same parent past 64 | `replaced` | As above | Seconds |
| Re-key by a new open (the session continues) | — | Sockets closed and connections revoked that an earlier key opened (§4.1); the current key's tabs reconnect | Seconds |
| App sharing turned off (configuration) | — | No new guest app permit, as ADR-0013 §7.1 | Next connection |
| CP cannot reach the engine | — | No `lease.extend` | ≤ 300 s |

The engine stays the enforcer: a tab connection is a permit and a session as any other, admitted at
every SYN (ADR-0013 §6.1).

## 6. Navigations into a tab (Q3)

**Today** no outside site can make the browser load an app path with the app's cookies (ADR-0003
§6.1). **Rule, kept:** no URL that arrives at a tab reaches the app with the jar's cookies unless the
user chose it in Lem's chrome, and nothing the browser remembers (reload, back and forward, session
restore) can stand in for that choice. **Two exceptions, by name:**

- **`/` itself.** Any link can load a tab whose session is live; the app's front page then loads
  without a click, with the jar's cookies, as the Workspace loads it.
- **ADR-0003 §6.2's unattributed `GET`**: another app in the same `lemhosted.app` partition can frame
  `a<core>/<path>`; that request carries no cookie and no `Origin`, and it rides the tab's open
  connection as it rides a Workspace connection today.

The mechanics:

- **`Sec-Fetch-Site` cannot tell.** A link clicked in a mail or chat app, a drag and drop or an OS
  share sheet arrives as `none`, exactly as a typed address or a bookmark does. So provenance is not
  used at all.
- **The tab's address is always `/`.** The shell's first act, before any request, is
  `history.replaceState(null, '', '/')` if its URL has any other path, a query or a fragment. The
  path and query it found are kept in memory only (and in the open's IndexedDB record across the
  §4.2 bounce). Reload, back and forward, and session restore all load `/`. The bounce and its
  return use `location.replace`, so they leave no entry.
- **The shell's own paths.** `/__lem/tab/start` and `/__lem/tab/land` read only their own fragment
  members (`w`; `i`, `c`); nothing from them reaches the app. Any other path under `/__lem/`,
  `/__bb` or `/__bitbang__/` opens the front page.
- **`/`, no query, no fragment:** the front page.
- **Anything else:** Lem's interstitial, before anything connects: "A link wants to open this page
  of *grafana*:" and the path and query in full, percent-encoded, wrapped, never shortened;
  **Open this page** and **Go to the front page**. The app is not framed, no connection is made and
  no request reaches the app until a click. **Open this page** sends the path and query as
  `init.path` (§3.2), never the fragment: a hash-routed app opens at that path's front.
- **Armed buttons.** The interstitial's, the confirm page's (§4.2) and **Stop sharing** (§7.3)
  follow ADR-0003 §7's rule for the copy question: they take nothing until 1.5 s after the later of
  the page becoming visible and focused and the last press anywhere, and a click counts only when
  its press began on the button while armed. A press too early relabels the button "Not ready
  yet" until it arms: one timer arms it and gives its label back together.
- **`POST`, any other method:** `t` hosts take only `GET`/`HEAD` but for the tab API.
- **Terminals** ignore path, query and fragment entirely (§9).

Why the interstitial and not always the front page: the owner's own links (a media item sent from
his phone) keep working with one armed click, and no URL reaches the app without one (§20 D5).

## 7. The Lem bar and what frames can do (Q4)

### 7.1 The bar

- One line, 32 px, above the frame, drawn by the shell: Lem's mark; the fixed **whose** mark: none on
  the user's own resource (its absence says it is theirs, as in the Workspace), **Shared with you** on
  a share, as the Workspace's [V `web/dashboard/src/components/sharing/Presence.tsx:593-608`], then
  "by *Alice*" outside it where the owner's name is known; the resource's name; the machine and, for
  a share, the role
  (**Can use**, **Can type**, **View only**); **the signed-in Lem account's name**; the presence
  indicator (§7.3); the connection's state and **Reconnect**; **Workspace**, a link that opens
  `app.lem.gg/workspace` in a new tab. On a narrow screen the names shorten first; the whose mark
  and the account do not. *2026-12-10: the whose mark is always present on a share and never
  hidden or pushed out of the row. In the live bar it is an icon mark at every width, its words
  one hover or tap away; on the confirm page and the interstitial it is the words (below).*
- *2026-12-08: ADR-0015 §9 changes this link to **Workspaces**, opening the Workspace. A tab opened
  from a pane moved that pane out (§13), so the Workspace it opens no longer holds it; the
  resource opens there again from its machine page, or from **Shared with you** for a guest.*
  *2026-12-09: the pane now stays in place, unconnected, with **Use here** (§13); the Workspace this
  link opens shows it so.*
- Names come from the CP (`/__lem/tab/me`) and are set as text, never markup, never from a frame;
  the document title is "*grafana* · *nas*". This replaces the chrome `D` draws around a frame today
  (ADR-0003 §5).
- Paused, ended and signed-out states say what the Workspace says (ADR-0013 §11).
- *2026-12-09: the connection's state is a chip, as the Workspace pane's: its dot and its words
  ("Connected · direct", "Connected · relayed", "Connected · relay only", "Connecting…"); on a phone,
  while connected, its dot and the path alone ("Direct", "Relayed", "Relay only"), any other state
  in its words, cut to fit. It is a button that opens the Workspace's **Connection**
  dialog, the same component (`ConnectionDetails`): state, path, detail, reconnects left,
  **Reconnect (n)** and **Relay only** / **Allow direct**. Everything in it reads the tab's own
  `ResourceConnection` and acts through its `reconnect`, whose permit is the tab API's signed
  `POST /__lem/tab/connections` with the transport chosen (§5.2): no route of `D`'s, and no new one.
  A guest's dialog is the one a guest's Workspace shows: the resource's and machine's names, no
  identifiers. The machine's own Direct-only setting stays on its machine page, not in either
  dialog. It is modal (the native `<dialog>`): keys typed while it is open, Escape included, stay
  out of the frame. A page the bfcache gives back closes it as its cover comes (§8).*
- *2026-12-09: one row at every width, 32 px (plus the safe area at the top). Below 640 px:
  - **In the row:** Lem's mark, the whose mark, the resource's name, the status chip, the account's
    name and **More**.
    - The whose mark is never cut (*2026-12-10:* the icon mark below).
    - The resource's name is cut, but never below 48 px, so it still says which resource.
    - The account is cut shorter (*2026-12-10:* 64 px, a guest's too; it was 48 px in a guest's
      row) but never leaves the row. The interstitial's bar, the same marks, keeps these rules too.
    - The chip shows the path alone ("Direct"). In a guest's row it is the dot alone, with no pill:
      a button the bar's height whose press area is 34 px wide, its words kept for a screen reader
      and in its title. It has a focus ring on keyboard focus only.
    - *2026-12-10: Lem's mark stays at every width (it went from a guest's row below 360 px while
      the whose mark was words).*
  - **Out of the row, into More:** "by *Alice*", the machine, the role in words, the presence indicator
    (a count on More's button while anyone else is here, and in its name, not a dot, so it is
    never read as the connection's dot), and **Workspaces**.
  - **Reconnect** leaves the row: the body says the state with its own **Reconnect**, and the
    chip's dialog has one.
  - **More**, an icon button, opens a panel holding: the account's name in full; for a guest,
    by whom, the machine and the role; the people here, with the owner's **Stop sharing**; the
    Program copy switch (§9), where it applies; and **Workspaces**.
  - The panel hangs from the bar's right end, bordered and shadowed, so it reads as part of the
    bar, never as content. It holds no secret and no control that grants anything: the switch only
    narrows.
  - While the panel is open, a clear backdrop covers the page. The press that closes it goes no
    further and never lands in the frame. If the frame had the keys when More was pressed, they go
    back to it as the panel closes, as after the Connection dialog (ADR-0015 §6), unless the user
    went to a field.
  - From 640 px up, the row is as before. **More** holds the Program copy switch alone and shows
    only where the switch applies.*
- *2026-12-10: the whose mark in the live bar, at every width.*
  - *It is an icon mark: a pill in the Workspace's guest-mark tint and border, holding the people
    icon and the role's icon (an eye for View only, a keyboard for Can type, a pointer for Can use,
    as the Workspace's role badges). No words in the row: "by *Alice*" and the role's words leave
    it, at every width. The machine's name stays from 640 px up.*
  - *It is a button named by the words in full, Lem's words and the role first and the owner's
    name last: "Shared with you · View only · by *Alice*". Hover or keyboard focus (never a touch)
    shows them as a one-line tooltip under it, inside the screen: Lem's words and the role are
    never cut, the owner's name sits in its own box and is what is cut, so a long name cannot push
    the role out. A role Lem does not know is left out, never shown as a word it is not. After
    Escape closes a panel opened from the keyboard, the tooltip stays away until the focus leaves.*
  - *A press (a phone has no hover) opens a panel under it: **Shared with you**, "by *Alice*",
    the machine and the role in words, the names isolated as text. The panel takes no focus, so it
    is a named group, not a dialog. It closes as More's does (a clear backdrop, Escape, the page
    losing the focus), and the keys go back to the frame as after More. The tooltip and the panel
    are the shell's, drawn over the frame, never in it.*
  - *Its press area is the bar's height. It is never on the user's own tab.*
  - *Where the user decides, the words stay: the confirm page (§4.2) and the interstitial (§6)
    show **Shared with you** and the owner as before. More's panel keeps its words.*

### 7.2 What a frame can do, and what it gains

Applies to app script in an app tab and to a compromised terminal frame (an xterm or `term.js` bug
fed hostile output, ADR-0003 §4) in a terminal tab: both are cross-origin with the shell.

| Attempt | Result | Bound |
|---|---|---|
| Read or rewrite the bar, the shell's DOM or memory | SecurityError: another origin | Same-origin policy |
| Use the key, a token, the per-open secrets | Not reachable: the shell's IndexedDB and memory | Same-origin policy |
| Use the tab API or socket | No credential to send; also refused on `Origin` and `Sec-Fetch-Site: same-site` (§5.2) | CP checks |
| Navigate the tab (`top.location`) | Refused: no `allow-top-navigation`, and the sandbox attribute is in the shell's DOM | Sandbox |
| Traverse the tab's history | Chromium refuses; Firefox and WebKit let a frame call `history.back()` and `go(-1)` (measured, M-4). It cannot choose the URL | The tab moves to its previous or next history entry: the page the user came from (an attacker's, if its link opened the tab) or the one after. A tab opened from the Workspace has a single entry (the bounce uses `location.replace`), so there it has nowhere to go; the same holds for `D` today |
| `window.open('')`: a top-level `about:blank` realm on the frame's origin (ADR-0003 §7) | With the shell's COOP the popup should get no opener [to measure, M-3] | Only that origin's own data, as today |
| Navigate the shell through a popup's `opener.top` | Blocked if M-3 holds; else a tabnab of the Lem tab, which then shows the attacker's address | COOP |
| Draw a fake bar or a fake Lem sign-in inside its area | Possible, as today in the Workspace | The real bar stays above; Lem never asks for credentials outside `app.lem.gg` and the IdP |
| Go full screen and hide the bar | Possible (`allow="fullscreen"`) | The browser's own exit notice |
| Spectre-class reads of the shell | Possible: the shell is on `lemhosted.app`, where any label, a hostile shared app's included, may share its process; `D` on `app.lem.gg` is site-isolated from them today. `Origin-Agent-Cluster: ?1` asks for separation [to measure, M-9] | Permits are bound to the certificate's fingerprint and single use. A read token gives the bar's names and presence for 300 s; TURN credentials give the user's relay allowance. Key material sits in the same process, so at worst the current key is read: it then gives that tab session's power, and keeps what it opened, until the next open in that browser or the parent session's end (§4.1) |

**The shared resource's owner against the guest.** Everything above, plus what ADR-0013 §7.1 already
records. New: a guest's app tab runs the owner's content first-party on `lemhosted.app`, beside the
guest's own tabs; its cookies there reach nothing of Lem's (§4.3), and it can evict the guest's own
apps' native cookies, as in the Workspace. In a guest's terminal tab, hostile output that exploits
xterm owns only the terminal frame, as in the Workspace.

**Residual, plainly:** a frame in a tab can still do what ADR-0003 §7 lists for a frame (drive and
relay its own connection while the tab is open, plus the 300 s lease); phish inside its area; cover
the bar in full screen; read the shell's memory through a side channel where processes are shared.

### 7.3 Presence and consent (ADR-0010 §2 items 5-6)

- On a resource that is shared (the owner's, with any active share) or is a share (the guest's), the
  bar shows a compact indicator: the number of people connected besides the user, and a dot while
  someone else is in. Its panel lists them by name with their mode, as the Workspace's presence
  line; a join or a leave shows a short note in the bar.
- The shell reads `/__lem/tab/presence` as the Workspace reads presence: every `PRESENCE_POLL_MS`
  while the page is shown, not while it is hidden, and at once when it is shown again
  [V `web/dashboard/src/lib/presence-store.ts:22-36`]. The CP answers for this one resource only.
- **The owner** gets **Stop sharing** on each person's line (armed as §6), through
  `/__lem/tab/shares/{share_id}/revoke`: the owner's tab's presence carries the resource's active
  shares, and a line whose `user_id` is a share's `grantee_id` gets that share's Stop sharing, as
  the Workspace ties them. Only the owner's own tab gets the list, and only for its one resource;
  revoke refuses any other share (`not_found`). Disconnecting one person is not built anywhere
  (ADR-0013 §9.1); when it is, it comes here too.
- **The owner's mark.** `tab.me`'s `owner_id` is the resource's owner, in a guest's tab too; the
  line whose `user_id` equals it reads "owner", as the Workspace's presence does. A guest learns
  nothing the Workspace's guest view does not already show (`share_item.owner_id`).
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
- **What a tab does with its end.** An open tab learns it from its socket (4001, which means
  sign-out or expiry) or a refused call; a closed tab at its next load, from `/__lem/tab/token`. The
  reason comes from the row, recorded before the socket closes (§5.3):
  - `signed_out` (sign-out, sign out everywhere, a disabled user): before any open or frame, the
    shell frames `a<core>/__bb/clear` (same-site, so it reaches the tab's partition), waits for
    `cleared`, then shows "Signed out of Lem" with **Sign in**;
  - `expired`, idle or absolute alike: it keeps the app's data and shows "Your Lem session ended"
    with **Sign in**, as the Workspace's frames keep theirs when a session expires;
  - `share_ended`: clears, as the Workspace does for a share (ADR-0013 §7.1);
  - `replaced` and `gone` clear nothing; if the parent later signs out, the CP rewrites them to
    `signed_out` in the sign-out's transaction, so the tab clears at its next load;
  - `rekeyed`: never clears. The shell re-reads the current record and asks again; if that key is
    `rekeyed` too (a window closed between an exchange and its write, §4.1), it starts a new open.
    This covers another window's re-key and an attacker's (§15) alike;
  - **unknown**: the current record in `lem-tab` (which exists only after an exchange succeeded)
    names a key no row has ever held (its row ended more than 30 days ago and was deleted with all
    its keys, or a reset): clears. It cannot tell why, so it takes the safe side at the cost of one
    app sign-in. A superseded key is never unknown while its row exists. With no current record at
    all (never opened, or the database gone with its key, §4.1) there is nothing to ask about and
    nothing is cleared: the tab simply opens. So both kinds of expiry keep
    data for 30 days and clear after. The token route says so with its own problem code,
    `unknown_key` (404), and the shell clears for that code only: any other 404 (own tabs switched
    off, which answers `not_found` to every `/__lem/tab/*` route; a signature that no longer
    verifies after the origin line changed) clears nothing and shows "not available right now",
    which recovers by itself when the route answers again (PR #252 review, S2-2).
- **No top-level hop at sign-out** through every tab's origin: it is one navigation per origin,
  fails half-way on a closed lid, and reaches only the tabs this sign-in opened (§20 D4).
- **What `clear` cannot reach:** native cookies an app set with `Domain=lemhosted.app` (`clear.js`
  expires only the host's own, path `/` [V `internal/control/web/clear.js:71-76`]), as today.
- **On a shared computer:** after Lem sign-out, apps opened in their own tab but closed keep their
  data, the app's own sign-in included, in that browser profile until the tab's address is opened
  again there. Nobody reaches the app through Lem without signing in (the tab session is dead; `a`
  hosts refuse top level), but the profile's data is readable with the browser's developer tools or
  from disk, as any website's. The sign-out page says: "Apps you opened in their own tab keep their
  data in this browser until you open them here again."

## 9. Terminals in their own tab (Q6)

- **Layout:** the shell at `t<core>` frames `r<core>/__bb/term`, cross-origin, with the terminal
  sandbox `D` uses [V `frame-host.ts:32`]; `term.js` is unchanged but for accepting its parent there
  (§3.2). The terminal document stays where it is, so the engine and `term.html` are unchanged.
- **No URL is input.** The shell never passes path, query or fragment to the terminal; its `init`
  has the fixed fields only, and the schema refuses `path` on a terminal's `init`.
- **Program copy.**
  - **Guests: always Off.** For a tab session with a share, the CP stores `off` whatever the body
    said; the frame's SYN declines copies and the bar never asks, as in the Workspace.
  - **The owner:** the mode comes from `D`'s storage, set in `D`'s chrome only, carried in
    `POST /v1/tabs` (exact `Origin`) into the tab session, and returned by `/__lem/tab/me`; no URL,
    query or fragment can set it. **Off**: no question. **Ask first**: the question is asked in the
    bar under ADR-0003 §7's rules (the 1.5 s arming, presses that began on the button, focus and
    the 3 s input window); **Allow** and **Not now** hold for that tab's page only, and nothing is
    stored on a label host. **Allowed**: as in the Workspace.
  - **The bar's Program copy switch** (the machine page's name for the setting), shown while the
    tab's mode is Ask first or Allowed, never in a guest's tab or under Off. Off pauses program copy
    in that tab's page: the frame writes nothing and asks nothing (the shell's `copy` message says
    `paused`). On gives back the mode it paused, as lowered since, never more: the pause is not a
    mode, the frame keeps the mode underneath and still lowers it only as above, and Not now or
    Allow given in the page hold as they were. A downgrade to Off while paused takes the switch
    away. A write held by the 250 ms rate limit is dropped when copy is paused or lowered, so an Off
    then On inside that window releases nothing. The pause lives in the shell's page only (nothing
    stored, the CP not told): a reload of the tab, or a new tab session, starts it on.
  - *2026-12-09: the switch is a row in the bar's **More**, at every width, with its label. While it
    is off, a program's copy (OSC 52 from the program, or a watched pane's copy the engine hands on:
    one sink in the frame) writes nothing and the frame says "A program tried to copy: Program copy
    is off." once (kept up, not repeated, while the program goes on). The user's own copy (a
    selection and Copy, a long press and the selection bar's Copy on a touch screen, Shift-drag over
    a program that tracks the mouse) is not program copy and the switch does not govern it.*
  - **A downgrade reaches open tabs.** When `D` lowers a machine's mode (to Ask first or Off), it
    sends `POST /v1/tabs/copy {machine_id, copy}`; the CP lowers the mode of that session's live tab
    sessions for that machine (never raises it) and pushes `tab.copy {copy}` on their sockets; the
    shell passes it to the frame as `D`'s `copy` message does. Seconds. A raise reaches tabs opened
    after it.
- **Clipboard stays write-only:** `Permissions-Policy: clipboard-read=()` on the shell; the frame's
  `allow` stays `clipboard-write` [V `frame-host.ts:31-38`]; no `navigator.clipboard.read`/
  `readText`, no `execCommand('paste')` in the shell (checked at build); an OSC 52 query is never
  answered (`term.js`, unchanged).
- **Roles in the bar:** View only, Can type, as §7.1. A view-only tab opens its stream as a view
  (`connection.create.response.mode`), as the Workspace does.
- **Mobile.** The key bar stays inside the terminal frame [V `internal/control/web/keybar.js:509-556`].
  The shell does for iOS what `D` does: `interactive-widget=resizes-content` and the visual
  viewport fit [V `web/dashboard/src/lib/viewport.ts:36`]. Measured by hand (M-6).

## 10. What does not change (Q7)

- **Workspace frames:** every rule of ADR-0003 and ADR-0013; the extra parent of §3.2 is accepted
  only from `t<own core>` at top level, which serves only Lem's shell.
- **`a` and `r` hosts** still refuse a top-level document (§6.1, O-08); `r<core of an app>` stays
  reserved for ADR-0003 §12's runtime split.
- **Cookies on label hosts:** none, as today (ADR-0003 §8.3).
- **App sharing's gate** (ADR-0013 §7.1): a guest app tab needs `app_sharing` and a version-4
  engine, as a guest app connection does.
- **Presence and consent** (§7.3): tab connections appear in others' presence as any connection.
- **Limits:** a guest's tab connection counts in his 2 connections per app, the share's 8 and the
  engine's guest caps (ADR-0013 §8). **Direct only** and **relay metering** follow the connection
  create path, unchanged: the guest's own allowance for a guest.
- **Audit** (§14), **revocation** (§5.3).
- **The admin dashboard** is not touched; its audit view lists the new types as any other.

## 11. Deployments whose frames are same-site with the dashboard (Q8)

**Off.** The CP offers own tabs only where the frames are cross-site with the dashboard, the site
check app sharing uses (ADR-0013 §7.1): otherwise `POST /v1/tabs` and `/__lem/tab/*` are
`not_found`, `t` hosts get the refusal page, and `me.response` has no `own_tab`.

- **No gain there:** same-site frames already use the first-party partition (top-level equals
  embedded, ADR-0003 §8.1), so the Safari motive does not arise.
- **Most risk there:** §6.1's rule "matters most" in that layout, and the shell would sit same-site
  with the dashboard's session.
- **One layout fewer** to test. Terminal sharing and the Workspace are unaffected.

## 12. Wire, engine and versions (Q9)

- **Engine: none.** A tab connection is a permit minted by the same code for the same principal,
  `sid` included; the engine sees what it sees today. The terminal and app documents stay on `r` and
  `a`, so the engine's `Origin` rule, which computes `a<core>` from the lease, is unchanged; the
  engine never parses a `t` label. No new claim, no control version. Every engine the CP accepts
  serves its owner's tabs; guest app tabs need control version 4 (Lem Engine 0.1.9), as guest app
  connections do.
- **Label grammar:** `^[art][a-z2-7]{20}\.<suffix>$` in `LabelHostPattern` and
  `protocol.IsOriginHost`, both used by the CP only; `host_regex` in
  `protocol/vectors/origin-v1.json` [V `:6`] and its cases gain `t` hosts. `lem-label.js` keeps
  `[ar]`: no frame runs on a `t` host. The harness edge's `$e2e_frame_origin` map
  [V `e2e/config/nginx.conf.template:23-26`] needs `t` only if an own-tab spec reads
  `/__e2e/session-seen` from a shell. The certificate and DNS wildcard already cover `t` hosts.
- **Browser ↔ CP** (`docs/protocol/messages.md`, with the code): `tab.create.request` (with
  `binding`) and `tab.create.response`, `tab.copy.request` on `cp_origin`; `tab.nonce.response`,
  `tab.session.request`, `tab.token.request`, `tab.token.response`, `tab.connection.create.request`
  (with `nonce`, `jkt`, `sig`) on `t` hosts, and the two presence routes' existing bodies; the tab
  signaling socket uses `tab.challenge` and `tab.auth`, then the signaling
  channel's connection messages and heartbeat, plus `tab.copy`; `me.response` gains
  `own_tab?: true`.
- **Frame channel:** `init.path?` (apps); the parent-origin and `targetOrigin` rules of §3.2.
- **Store:** migration 17, `tab_sessions` and the keys each row has held (§5.1). Codes, the nonce
  key and spent set, and tokens live in memory: a CP restart forgets them, which costs **Open
  again** for an open in flight and a new nonce and token otherwise.
- **Dashboards:** one build with the CP, as today; a stale shell reloads on the frame's `ready`
  build check, as `D` does.

## 13. Interface

Vocabulary: "app", "terminal", "Workspace", "Lem Engine". `lemhosted.app` is never shown by Lem.

- **Where.** "Open in its own tab" on a Workspace pane's head, for the owner and for a guest (a
  guest's pane gets none of the owner's items, Rename, Details or Share: this one is there for
  both), and on the resource's Details. On the head it is an icon button (ArrowSquareOut) named
  "Open in its own tab: <label>", beside Full screen, and not in More as well (2026-12-09: one
  entry for one action, one tap from the pane; it was More's first item). It is its label only
  (2026-12-08: the line under the menu item only restated the label). For an app, the confirm page, and the Details button's tooltip, say "You
  sign in to the app once more there.", the one fact the label does not carry.
- **A move.** From a pane (its head's button, Safari's line), and from Details while the resource has a pane
  in that Workspace page, the open is a move. The intent says so (`move`). When the control plane
  mints the tab's code for it, the open page (`/tab/<label>`, the dashboard's origin) writes
  `lem.tab.moved.v1.<w>`. The Workspace page that opened the window hears that as a storage event
  of its `localStorage`. It listens for 15 s; a later mark moves nothing and is pruned.
  - *2026-12-09, replacing "closes the pane":* the pane **keeps its place** and lets go of its
    connection, as a picture-in-picture or popped-out window does. Its frame and connection are torn
    down (no second connection, relay allocation, terminal size or guest place), and its body shows
    "In its own tab" and **Use here**. In the tab strip, its entry shows an "open elsewhere"
    mark in place of the connection's dot, named "In its own tab"; the status line says the
    same. The state is worded apart from the action that caused it, so it does not read as a
    control, and the pane head has no connection chip, there being no connection to show. Its
    order, layout and stored entry stay. This browser
    keeps the state per user and Workspace tab ID (`lem.workspace.elsewhere.v1.<user>.<tab id>` in
    `D`'s `localStorage`, removed at sign-out and when the tab is closed or leaves the stored
    workspace), so a reload connects no second copy. **Use here** connects the pane again; the pane
    head's button is **Use here** (ArrowSquareIn) in place of "Open in its own tab", and its X closes it. From Details,
    every pane of the resource that is still connected lets go. Opening the resource again from the
    rail or its machine page shows its placeholder pane, as for any tab already open; it does not
    connect it.
  - Other Workspace pages of the same user in this browser follow: each hears the state's
    `localStorage` key set (a storage event, with the same `storageArea` check as the mark's, and
    for this user's keys only) and lets go of its pane of that tab. **Use here** is the page's own:
    the key goes, and the other pages keep their placeholders until their own **Use here** or a
    reload. No page's pane connects because of another page, so this path never makes two connected
    panes.
  - The own tab is left as it is when the pane is used again: `D` has no route that ends one tab
    session (`replaced` is the 65th row's eviction, not a target), so a terminal has two viewers
    until the tab is closed, and an app two frames with their own storage. Nor does `D` learn that
    the tab closed (no channel crosses to the t host, and presence is read only for shared
    resources and does not tell a tab from a pane), so the pane stays as it is until **Use here** or
    its X.
  The pane lets go **when the code is minted**: before the shell exchanges it and before the tab
  connects. If the tab fails after that, it shows its failure, with **Open again** where the
  failure allows it and **Workspaces**. A terminal's session and output are intact; an app frame's
  unsaved state went with its frame. A blocked window, an intent storage refused, a stale intent
  (the confirm page), a refused mint, or an open from Details with no connected pane writes no
  mark, and the pane stays connected. Nothing crosses to the t host.
- **Safari, once per app:** a line over the app's pane in the Workspace: "Safari signs you out of
  apps in the Workspace." **Open in its own tab** · an X named **Dismiss**; on a narrow pane the
  buttons wrap under the sentence. Kept in `D`'s `localStorage`, removed at sign-out. Shown on WebKit only; detection is
  display only.
- **Confirm page** (§4.2), **interstitial** (§6), **bar and panel** (§7), in the words given there.
- **Sign-out page:** the line of §8.
- **Home Screen:** Safari's "Add to Home Screen" works as a bookmark of the tab's `/`. No web app
  manifest and no `apple-mobile-web-app-capable`: a standalone web app has storage of its own on
  iOS (M-6), and has no address bar to show whose origin it is. *2026-12-09:* the shell's document
  gives Lem's icon (`apple-touch-icon`, the dashboard's, an opaque 180 px PNG served among the
  shell's own files under `/__lem/tab/assets/`, the same bytes and headers on any t host, with or
  without a session) and the name "Lem", then the resource's once the shell knows it
  (`apple-mobile-web-app-title`); before, iOS drew a letter.
- **Not available:** an engine too old for a guest app tab is the uniform not found, as in the
  Workspace; a same-site deployment shows no such button.

## 14. Audit

The existing permit audit records only refusals [V `internal/cp/audit/audit.go:66-67`]; a guest's
connection is `share.connected` (ADR-0013 §9.3). New, in the closed set:

- `tab.opened`: one per successful exchange; actor, session, machine, resource, grant (for a share),
  network.
- `tab.exchange_refused`: a refused exchange, with its reason (`spent`, `expired`, `binding`,
  `signature`, `access`, `no_record`); actor (the code's), session, resource, network. Concurrent opens produce
  none (§4.3).

No path, code, `o`, binding, key, token, query or app content is ever recorded. Tab endings follow
`session.revoked` and the `share.*` events; a Stop sharing from a tab is `share.revoked`, as from
the dashboard.

## 15. Threats

| Actor | Target | Control | Residual |
|---|---|---|---|
| Another Lem user (Mallory) | Put her own app or terminal, under Lem's bar, in the victim's browser | Code bound to a per-open secret and a key that exist only in the minting browser; labels resolved by the victim's own dashboard, no redirect for an unknown label; the bar's whose mark and account (§4.3, §7.1) | — |
| A hostile app on another `lemhosted.app` label | Toss cookies at `t` hosts (`Domain=lemhosted.app`, nameless, `__Host-` bypasses) | No cookie is a Lem credential on label hosts; nginx strips `Cookie`; the key and secrets are in `t<core>`'s IndexedDB (§4.3) | — |
| Another site | Mint a tab, choose its target | No `GET` mints; exact `Origin`, `Sec-Fetch-Site`, `Lem-User` on `POST /v1/tabs`; URL built by the CP (§4) | Lem's confirm page shown unprompted |
| Another site | Ride the intent | `w` known only to `D` and the window it opened (§4.3) | — |
| Another site, or another page | Disconnect a Workspace pane (the move's mark, §13) | Only `D` writes `D`'s `localStorage`; the mark is written only after a mint for this page's own fresh moving intent, under its `w`, and heard only by the page watching that `w` in `localStorage`, for 15 s (§13) | Riding the intent (above) would also leave the pane in place unconnected: a nuisance, undone by **Use here**; a terminal's session survives, an app frame's unsaved state goes |
| Another site, mail or chat link | An app path with the user's cookies | Every non-`/` URL is removed and shown on the armed interstitial; `POST` refused (§6) | `/` loads unprompted; the user clicks **Open this page** on a hostile link, reading its path |
| Another site | Double-click a Lem button | ADR-0003 §7's arming on the confirm, interstitial and Stop sharing buttons (§6) | — |
| Network, logs, `Referer`, history sync, a screen share | The code, `b`, `i` | Fragment, removed before any request; `no-referrer`; a code is bound to `o` and a key, and a code that lands where no open started is burnt at once (§4.2 step 7) | A site that forged `#b=` with its own `o` and key, got the victim's armed **Open** on a confirm page for the victim's own resource, and reads the victim's address between landing and the burn (≤ 60 s if the page never runs) holds a code for that resource. Its exchange re-keys the victim's tab session to the attacker's key: the victim's tabs get `rekeyed`, lose their connections and re-open (nothing cleared), and the attacker holds that tab session until the victim's next open or the parent's end |
| App content, or a compromised terminal frame (own resource or a shared one's owner) | The bar, key, tokens, signaling | Another origin; sandbox in the shell's DOM; no ambient credential; power needs a fresh key signature (§5.2, §7.2) | Side-channel reads where processes are shared: a read token (names and presence, 300 s), TURN credentials, at worst the current key (that tab session's power, and what it opened, until the next open or the parent's end); fake UI inside its area; full screen |
| App content | Navigate or tabnab the Lem tab | No `allow-top-navigation`; COOP; every tab entry is `/` | Popup `opener` [to measure on Safari, M-3]. On Firefox and WebKit, history traversal: the frame moves the tab to its previous or next entry, which it cannot choose; a tab opened from the Workspace has a single entry (M-4, §7.2) |
| Anyone who knows a `t` label | Learn whether it has a tab session | The shell document's `frame-src` names the `a` or `r` host only for a label with a tab session or a remembered code; database lookups for it are cached per host for 30 s | Whether a label has ever been opened in a tab, and whether it is an app or a terminal; nothing else (§3.3) |
| App content | Phish a Lem sign-in | Sign-in only at `app.lem.gg` and the IdP; the shell has no form | A user who signs in to a fake form anyway |
| App content | Persist after sign-out | Tab clears on `signed_out` and on an unknown end, open or at next load (§8) | Closed tabs' data on a shared computer until reopened |
| Hostile terminal output | Type, read the clipboard | No URL input; write-only clipboard; copy rules of ADR-0003 §7; guests Off (§9) | As ADR-0003 §7 (pastejack) |
| A link | Set program copy or type a command | Mode only from `D`'s `POST`; no URL member reaches `term.js` | — |
| A program that abuses copy | Keep copying after the user turned it off | Downgrade pushed to open tabs (§9); the tab's Program copy switch, which the frame honours at once | The seconds of delivery |
| The tab's Program copy switch | Grant copy a tab never had, or lift an Off | The switch pauses and gives back only the mode the frame holds; the frame takes no raise from it (`pausedCopy`, §9) | — |
| Ex-guest | Keep using a tab | The row checks the share at every token and call; ending revokes its connections; engine expiry (§5.3) | What he already downloaded |
| Owner | Not knowing who is in his shared resource while in a tab | Presence and Stop sharing in the bar (§7.3) | Disconnect one person is not built (ADR-0013 §9.1) |
| Malware or a person with the unlocked profile | Use the key | Non-extractable; usable only by script on `t<core>` in that profile; replaced at every open; authorises nothing once the parent session ends | Until the next open or the parent session's end, for that one resource, as any open tab |
| CP database only | Grant a tab | A `tab_sessions` row gives no more than the live session row it can already write (ADR-0013 §6.4); the engine checks every permit and grant | As ADR-0013 §6.4 |
| Compromised CP | Everything | — | As ADR-0002 §12: no new power |

## 16. Tests

Each `SECURE:` (Go) or `[secure]` (Playwright, vitest) test plants the attack and fails with its
control removed. Lanes as ADR-0013 §13; `runtime-e2e` is `scripts/runtime-e2e.sh`. **Every
`[secure]` spec in `web/tests-runtime` gets an entry in `web/tests-runtime/fakecp/mutations.json`**
(the control removed, the spec that must then fail), so `scripts/runtime-mutations.sh` checks it.

| ID | Attack, expected result | Control | Where, lane |
|---|---|---|---|
| OT-01 | `GET /tab/<label>` from `evil.test`, typed, and after sign-in → no code minted; `POST /v1/tabs` without `Origin`, with a foreign one, `Sec-Fetch-Site: cross-site`/`same-site`, another `Lem-User`, another user's resource, an ended share, an app share without `app_sharing`, no `binding` → refused, no code | §4.2 | `internal/cp` unit; probe |
| OT-02 | `POST /v1/tabs` with any URL, host, path or unknown member → `bad_request`; the answer's URL is always `https://t<core of that resource>…/__lem/tab/land#i=…&c=…` | §4.4 | `internal/cp` unit |
| OT-03 | Exchange: code twice, after 61 s, at another `t` host, with `Origin` of `a<core>` or `r<core>`, after the parent signed out, a wrong `o`, a `jwk` whose thumbprint does not give `b`, a signature by another key, over another code or in DER form, a `jwk` with another curve, an off-curve point or a private member → `not_found`, `tab.exchange_refused` with that reason; `{code}` alone → code spent, `no_record`; `{code}` alone with a code that never existed → the same answer, no audit row | §4.2, §5.2 | `internal/cp` unit, fake clock |
| OT-04 | `[secure]` **binding**: a code minted by user X (script, X's `o` and key) opened in a second browser context signed in as Y or not at all → `not_found`, no bar, the app sees nothing; Y sent to `t<X's core>` → Y's dashboard "Not found" and no navigation to any `t` host; a forged `#b=`/`#i=` on Y's dashboard, Y clicks **Open** → Y's land page burns the code before any other request, and the forger's exchange of it, with the forger's `o` and key, then fails | §4.2 step 7, §4.3 | probe; `own-tab.spec.ts`, two contexts |
| OT-05 | `[secure]` **tossing**: a hostile app on the user's own label sets `Domain=lemhosted.app` cookies named `__Host-lem_tab`, nameless (`=__Host-x=v`), case variants and 4 KB fillers; in the lanes (whose edge passes `Cookie`) the cookies reach the CP and change nothing: the user's tab still opens, refreshes and calls; through the deployed edge no `Cookie` reaches the CP on `t` hosts; a copied token or `jkt` of another browser gives nothing | §4.3, §5.2 | `own-tab.spec.ts`, three lanes; `scripts/bundle-test.sh` (deployed edge) |
| OT-06 | `[secure]` **power needs the key**: a valid read token used from another client (probe) on `connections`, `revoke` and the socket's `tab.auth` → refused, no permit; a signature for one purpose (`token`) presented for another (`connect`, `socket`, `revoke`), with another `fp_b` or `share_id`, at another host, with a reused or 61 s old nonce, a nonce whose MAC or host is wrong, a nonce whose first attempt failed its signature → refused; a socket answering with a nonce issued by the nonce route or on another socket → closed; `fp_b`, `share_id` or `transport` malformed or containing LF → refused before any signature check; a `jkt` with no row → `not_found`, a superseded one → `rekeyed` and no power; `me` and `presence` without a token, with an expired one, with another tab session's or host's → 401; socket without `tab.auth` in 5 s → closed 4002, nothing sent; a socket whose tab session ends → closed, its connections revoked; API headers present | §5.2 | `internal/cp` unit; probe |
| OT-07 | `[secure]` after `start` and `land`: no fragment in `location`; the upstream's requests, `document.referrer` in the content frame and every request but the exchange carry no code, `o`, `b`, `i`, `w` | §4.4 | `own-tab.spec.ts`, three lanes |
| OT-08 | `[secure]` hostile app in its own tab: `top.document`, IndexedDB of `t<core>`, the tab API and socket with and without credentials, `top.location`, `history.back()`, `window.open('')` then `opener.top.location`, forged `init`/`copy` posted to the shell → each fails; the bar's text and box unchanged | §7.2 | `hostile.spec.ts` in a tab, three lanes |
| OT-09 | `[secure]` planted script in the terminal frame of an owner's and of a guest's terminal tab: the same list as OT-08 → each fails; the guest's bar still says **Shared with you** | §7.2, §9 | runtime-e2e, three lanes |
| OT-10 | `[secure]` `evil.test` link, `window.open` and a typed address to `t<core>/x?y`, `/?y`, `/#/admin` → URL becomes `/` before any request; interstitial shows the whole path; the upstream records nothing until **Open this page**; then a reload, `history.back()`/`forward()` and a browser restart → `/` or the interstitial, never `/x`; `/__lem/x`, `/__bb/x` → front page; **Go to the front page** → `/`; cross-site `POST` → refused | §6 | `own-tab.spec.ts` |
| OT-11 | `[secure]` interstitial, confirm page and Stop sharing: a click within 1.5 s of showing or focus, and a press that began off the button, do nothing | §6 | `own-tab.spec.ts`; vitest |
| OT-12 | `init.path` vectors: query kept, fragment refused, `/__bb/x`, `/__bitbang__/x`, `/__lem/x`, `//h`, CR/LF → refused; terminal `init` with `path` → refused | §3.2 | `lem-wire` vectors; `node --test` |
| OT-13 | `[secure]` terminal tab opened with `?c=ls%0a`, `#ls%0a`, path `/ls%0a` → the engine's terminal receives no byte until a key | §9 | runtime-e2e |
| OT-14 | `[secure]` the shell's `Permissions-Policy` has `clipboard-read=()`; the shell bundle contains no `clipboard.read`, `readText`, `execCommand('paste')`; per engine: Chromium rejects a planted `readText()`, Firefox and WebKit return no text without the user's own Paste confirmation; an OSC 52 query is not answered | §9 | runtime-e2e, three lanes; dashboard check |
| OT-15 | `[secure]` owner: mode Off → no copy, no question; Ask → question in the bar, Allow holds for the page only; `?copy=allow`, a fragment, a `copy_ask` storm → nothing granted; guest tab with `copy: "allow"` in the body → stored `off`, SYN declines, no question; lowering the machine to Off in `D` with a tab open → the tab's next copy refused within 5 s; `POST /v1/tabs/copy` with `allow`, or `ask` over `off` → no change, nothing pushed | §9 | runtime-e2e `copy.spec.ts` in a tab; `internal/cp` unit |
| OT-16 | `[secure]` a resource or owner named `<img src=x onerror=…>` → text in the bar, title and confirm page; an owner's tab shows no whose mark and the account in the bar; a guest's shows the whose mark in the bar (an icon mark, its name, tooltip and panel giving **Shared with you**, the role and the owner) and **Shared with you** and the owner in words on the confirm page and the interstitial, also when the share is named like one of the guest's own resources | §4.2, §7.1 | `own-tab.spec.ts`; vitest |
| OT-17 | Sign out with a tab open → its connection closed ≤ 5 s, `signed_out`, app canaries cleared; idle and absolute expiry (clock), each before and after the sweep → `expired`, canaries kept; a load 31 days after either → cleared; a token request racing sign-out never answers `expired` for a signed-out parent; stop sharing with a guest's tab open → closed ≤ 5 s, cleared; user disabled → closed, cleared; a bfcache restore after sign-out shows signed out | §5.3, §8 | probe; `own-tab.spec.ts`; `internal/cp` unit |
| OT-18 | `[secure]` canaries (storage, IndexedDB, Cache; not `SameSite=None` cookies) in the tab are not visible in the Workspace frame and back; a restart keeps the tab's on every engine; sign out with the tab closed, then load it → cleared before the app frame loads; the current record pointing at a key no row has held → cleared; at a superseded key (`rekeyed`) → never cleared, a new open; `lem-tab` deleted entirely → a new open through the dashboard, canaries kept | §4.1, §8, M-1 | `frame-site.spec.ts`, own-tab profile |
| OT-19 | Samesite lane: no `own_tab` in `me`; `POST /v1/tabs` and `/__lem/tab/*` → `not_found`; `t` host top level → refusal page | §11 | probe (samesite); `internal/cp` unit |
| OT-20 | A frame given `init` by a top-level `t` host of another core, by `a<own core>`, `r<own core>`, by a parent that is not top → inert; before `init` it posts `ready` only to `D` and `t<own core>`; after, only to `init`'s origin; existing O-01 to O-21, SA-10, SA-11 green | §3.2, §10 | `hostile-app.spec.ts`; `node --test` |
| OT-21 | `[secure]` `a<core>/__bb/start`, `/__bb/clear`, a worker-built app document and the worker's new-tab page, and `r<core>/__bb/term`, framed by `t<other core>` or `evil.test` → refused; the shell framed by anyone → refused | §3.2 | `hostile.spec.ts` |
| OT-22 | `t` hosts: the shell only to `Sec-Fetch-Dest: document`, `Mode: navigate`; `iframe`, `empty`, absent → refusal page; no `/__bb/`, runtime file or worker; only the shell's files under `/__lem/tab/`; CSP `frame-src` exactly the one `a` or `r` host; `a` and `r` hosts still refuse top level (O-08); label grammar vectors accept `t`, `lem-label.js` does not | §3.2, §3.3, §12 | `internal/cp/serve` unit; vectors |
| OT-23 | A guest's third connection (Workspace, two tabs) → `limit_reached`; a guest's tab relays on his allowance; direct only honoured in a tab | §10 | probe |
| OT-24 | `[secure]` presence: the owner's tab lists a guest attached to his shared terminal and app within the Workspace's bound; with two shared resources on the machine, the CP's answer holds this resource's rows only; a guest's tab lists the owner and the other guests; the owner's Stop sharing from the tab closes the guest ≤ 5 s; a guest's token cannot call the revoke route; another resource's share → `not_found`; the owner's tab's presence lists this resource's active shares only, a guest's tab none; `tab.me`'s `owner_id` names the owner in both, so the panel marks exactly one line owner | §7.3 | probe; `own-tab.spec.ts`; `internal/cp` unit |
| OT-25 | Caps: one client address that requests nonces and fails signatures for a host at its full rate → `429` for that address only, and that host's shell still gets nonces, refreshes, connects and opens its socket; one address sending its network's whole rate → refused past its own 120, charging nothing, and another address of its `/24` still served; past 20 codes per user → `429`; a fifth read token replaces the oldest; only issued nonces enter the spent set, 600 at most per wider network; the address table and the network table filled by others → a newcomer is still served, by the network's rate; a network's `429` carries `scope: network`; sockets awaiting `tab.auth` past 4 per address or 16 per network → `429`, past 4,096 → `503`; reads 60 a minute per token, so two windows of one tab session each read at the shell's rate, and 240 per tab session however many tokens it mints; `Retry-After` on the `429`s; an absent `Sec-Fetch-Site` accepted on the signaling upgrade only; a resent code without fetch headers → counted, audited `spent` once; 65th tab session of a parent → the least recently used ends, its connections revoked; a 17th pending open → the oldest record dropped | §4.2, §5.1, §5.2 | `internal/cp` unit; vitest |
| OT-26 | `tab.opened` once per exchange, `tab.exchange_refused` with the right reason; no row holds a path, code, `o`, binding or token | §14 | `internal/cp` unit |
| OT-27 | Closing the tab ends its connections ≤ 300 s; a tab socket cannot extend or receive messages for a connection made by `D` or another tab session | §5.2 | probe |
| OT-28 | `[secure]` **intent and concurrency**: an intent is used once, only within 60 s, only for its label, only with its `w`; a start page opened by `evil.test` during a Workspace open gets the confirm page and the Workspace's own tab opens; two clicks and a bookmark of one label in three windows → three live tabs, one tab session, one current key that the CP and `lem-tab` agree on, no `tab.exchange_refused`; after the third open the first open's key gets `rekeyed` and the sockets and connections it opened are closed and revoked ≤ 5 s, while the tabs reconnect with the current key; **no clear in either race**: (1) tab A's signed request with key 1 held while window B's exchange re-keys to key 2 (A's request completes before B's exchange, by the shared lock; with the lock removed, A gets `rekeyed` and re-reads), (2) window B closed between the CP's success and its write of the current record → the next load gets `rekeyed`, opens again, app canaries kept; a new parent session (sign out, sign in, open) → a new key and row; without `navigator.locks` the shell refuses to open | §4.1, §4.3 | `own-tab.spec.ts`; vitest |

## 17. Build sequence

| Step | What | After | Engine release | Security-relevant, independent review |
|---|---|---|---|---|
| 0 | **Measurements** M-1 to M-10 below, in a harness-only page in an own-tab profile of `frame-site.spec.ts` on Chromium, Firefox, WebKit; Safari (macOS) and iOS by hand (owner and operations) | — | No | — (measurement) |
| 1 | **Wire contract:** §12's messages, the `t` grammar, `init.path`, the parent and `targetOrigin` rules; vectors | 0 | No | With 2 and 3 |
| 2 | **Control plane:** `t` host routing, `POST /v1/tabs` and `/v1/tabs/copy`, codes, nonces and tokens, migration 17, the tab API with key checks, the shell document and headers, lease conditions, revocation with end reasons in the revoking transaction, presence and Stop sharing routes, audit, caps, site check; behind a deployment switch, off | 1 | No | **Yes**: every route, with a hostile app, a second user and a grantee account |
| 3 | **Runtime:** the extra parent and `targetOrigin` in `lem-frame.js`, `term.js` and `clear.js`, `init.path` in `app-frame.js`, `frame-ancestors` in the CP and the worker (`reframe`, `newTabPage`) | 1 | No | **Yes**: frame admission |
| 4 | **Shell:** the dashboard's second entry: key and open records, bar, panel and presence, connection driver on the tab API, interstitial, copy question and pushes, iOS viewport, end handling and clearing, bfcache | 2, 3 | No | **Yes**: key use, copy, input, clipboard, names, arming |
| 5 | **Dashboard:** menu item and intent, `/tab/<label>` with resolution, confirm and binding, the downgrade call, Safari line, sign-out page line | 2 | No | **Yes**: the binding and arming |
| 6 | **End to end:** §16 on every lane, the mutations entries; then the switch on in production and removed | 2-5 | No | **Yes**: each test fails without its control |

**Measurements (step 0), with what happens if each fails:**

| # | What | If it fails |
|---|---|---|
| M-1 | `a<core>` framed under a top-level `t<core>` of the same site uses the same storage as `a<core>` at top level (`localStorage`, IndexedDB, Cache, worker registration), not the Workspace's; it survives a browser restart, WebKit's `localStorage` included | Own tabs for apps give no motive on that engine: **stop**, and put the result to the owner. (A) is not a fallback (§3.1) |
| M-2 | The worker registers and controls there, in private and strict modes too (B-4, B-8 in this layout), Brave included | Apps in tabs show the same error the Workspace shows there |
| M-3 | With COOP `same-origin` on the shell, a popup opened by a cross-origin frame has no opener | Accept, as `D` today has the same popup; record the tabnab residual in §7.2 and §15 |
| M-4 | A frame without `allow-top-navigation` cannot traverse the tab's own history entries, nor navigate it through a popup | Accept: every entry is `/` (§6); record it |
| M-5 | A non-extractable ECDSA P-256 `CryptoKey` in `t<core>`'s IndexedDB survives a browser restart in Safari, Firefox and Chromium, and how long Safari keeps it for a site used only through tabs (the 7-day cap on script-writable storage); what private windows do | A tab opens again through the dashboard after each loss (§4.1): cost, not risk. Say the measured lifetime in §13 |
| M-6 | iOS: the key bar, the keyboard and the visual viewport at top level; whether a Home Screen web app (storage of its own) could complete §4.2 | Terminal tabs on iOS wait for a fix; the Home Screen stays a bookmark |
| M-7 | `replaceState` before any request keeps the fragment and a foreign path out of the session history entry on every engine | **Stop**: §6 needs it |
| M-8 | A reload, back and forward, and a session restore of a tab load `/` | **Stop**: §6 needs it |
| M-9 | Whether `Origin-Agent-Cluster: ?1` gives the shell and the frames separate processes (informational) | The §7.2 residual stands as written |
| M-10 | Cookie tossing at a `t` host from another label: `Domain=lemhosted.app`, nameless and case-variant `__Host-` names, per engine (informational: no Lem credential is a cookie on label hosts) | Nothing to change; OT-05 holds either way |

## 18. Non-goals

Public access or any visitor (ADR-0011, withdrawn 2026-12-08; postponed when written); top-level app documents (frame-busting,
OAuth to the app, COOP+COEP: still ADR-0003 §12's LATER "isolated top-level tab"); mirroring the
app's path into the address bar (§20 D5); a web app manifest; Disconnect one person (not built
anywhere); a native app or browser extension; a tab for a resource the user cannot open in the
Workspace; own tabs on same-site deployments.

## 19. Alternatives rejected

| Alternative | Why not |
|---|---|
| Serve the owner's own frames same-site again (`*.u.lem.gg`), so Safari keeps their storage | Ruled out by the owner: the same-site position against the dashboard (session cookie on app requests, cookie eviction, process sharing) is not worth it |
| Move an app to the cross-site domain only once it is shared | One-way, signs every browser out of that app once, reloads its open tabs, and a larger build than this |
| Shape (A), the shell at `a<core>` (ADR-0011 §6.2 as is) | App script owns the shell (§3.1) |
| Shape (B1), the shell at `r<core of the app>` (revision 2) | A terminal's shell would share the terminal frame's origin: a compromised terminal frame, in a guest's tab fed by a hostile owner, owns the bar and the tab API (review N-2) |
| A code not bound to the browser (revision 1) | A bearer: anyone mints one for their own resource and puts it in a victim's browser under Lem's bar |
| A state cookie and a `__Host-lem_tab` session cookie (revision 2) | Rest on `__Host-` holding against a same-site writer, which the design itself admits (a hostile shared app); and they need nginx to pass `Cookie` on label hosts |
| The open key's thumbprint alone as the open's binding | Whoever saw the fragment on its way to the dashboard (`i` and the thumbprint) could mint a code for their own resource bound to them, and the victim's shell, which holds that record and key, would complete it; `b` mixes in `o`, which never leaves the shell |
| A bearer token for every route (revision 3) | A token read through a side channel would create connections and a socket that outlive it (review R-1); power now needs a fresh signature (§5.2) |
| Signing every request, reads included (DPoP style) | `me` and `presence` are polled; a nonce and a signature for each read adds a round trip for no gain, since a read token can create nothing |
| A separate Workspace flow (blank window, `POST`, set location) | Two paths to secure; the intent gives the Workspace the same path without a second click |
| Trusting `Sec-Fetch-Site: none` as the user's own choice | Mail and chat links arrive as `none` (§6) |
| A bounce `GET` that mints, trusting `Referer` from the label | `GET` with a side effect; `Referer` can be stripped; app script on the label can forge that provenance |
| Code in the query, or a form `POST` to the label host | Query: logs, `Referer`, history. Form: needs `D`'s `form-action` widened [V `serve.go:109-112`] and a cross-site `POST` accepted on label hosts |
| A new close code for sign-out versus expiry | The end reason from the row answers it without touching the signaling catalogue (§8) |
| A top-level clear hop through every tab origin at sign-out | §8 |
| A `presentation: tab` permit claim | The engine has no use for it; it would need an engine release |

## 20. Decided

The owner ruled on 2026-12-07, on every question as this ADR recommended. The design is accepted;
the build is gated on step 0's measurements, M-1 first (§17).

| # | Question | Decision |
|---|---|---|
| D1 | The tab's shell on a third label kind, `t<core>`, framing the resource's unchanged `a` or `r` origin (B2)? | **Yes** (§3.1) |
| D2 | List `lemhost.app` on the public suffix list (ADR-0013 Q4)? A listing makes `t` and `a` cross-site and turns own tabs for apps off | **No, not while own tabs for apps are wanted.** This supersedes ADR-0013 Q4's recommendation to apply now |
| D3 | The tab's credential: the key only, or the key plus a `__Host-` cookie? | **Key only, no cookie** (§4.1, §5.2) |
| D4 | Clear closed tabs' app data at sign-out with a top-level walk through them? | **No.** Clear at the next load (§8); the sign-out page says: "Apps you opened in their own tab keep their data in this browser until you open them here again." |
| D5 | Deep links: an interstitial for every non-`/` URL, or the front page only? | **Interstitial** (§6); mirroring the path into the address bar is later, with its own review |
| D6 | Carry "Allowed" program copy into the owner's tabs? | **Yes**; downgrades reach open tabs; guests are always Off (§9) |
| D7 | Own tabs on deployments whose frames are same-site with the dashboard? | **Off** (§11) |
| D8 | The bar's **Workspace**: a new tab, or this tab? | **A new tab** |
| D9 | Does using a tab keep the dashboard session from idling out? | **No** (§5.1) |
| D10 | Own tabs for guests? | **Yes, apps and terminals** (§7.2, §9) |
| D11 | Two sign-ins to the app (Workspace and tab)? | **Accepted**, and said in the menu (§13) |

*2026-12-10:* the owner asked for the bar's "Shared with you" badge to be an icon with a hover
state, to save space (§7.1). Everything else in §7.1's 2026-12-10 notes is the implementer's
design, not an owner ruling: the icon mark at every width, 1280 px included; the role's icon in
it; "by *owner*" and the role's words out of the row at every width; the machine's name kept from
640 px up; the tooltip on keyboard focus too, and its order and cut; the accessible name's
wording; the tap panel and how it closes; the words kept on the confirm page and the
interstitial; Lem's mark restored at every width; and the guest's account cap raised from 48 px
back to 64 px.

## 21. Changes to earlier decisions

Each has a one-line pointer, dated 2026-12-07, where it lives.

| Where | Today | Becomes |
|---|---|---|
| ADR-0003 §3 | Prefixes `a` and `r`; Host regex `^[ar]…` | Plus `t<core>`, the tab shell, never a frame origin (§3, §12) |
| ADR-0003 §4, §5 | A frame's only parent is `D` | `D`, or `t<own core>` at top level (§3.2); `init.path?` for apps |
| ADR-0003 §6.1 | Label hosts refuse every top-level document | `a` and `r` hosts unchanged; `t` hosts serve the tab shell on deployments with own tabs (§3.2, §6) |
| ADR-0003 §9.4 | Sign-out clears every recorded app origin | Plus tabs clear on `signed_out` or an unknown end, open or at their next load (§8) |
| ADR-0002 §10 | Lease tied to the session and the signaling socket that opened the connection | For a tab connection: the tab session, its parent and the tab socket (§5.2) |
| ADR-0011 §6.2 | The bootstrap design for publications | Its page design reused for own tabs on label hosts; publishing unchanged and postponed (withdrawn 2026-12-08) |
| ADR-0013 §7.1 | `Domain=lemhosted.app` cookies "flood nothing that matters" | Still true with own tabs: no Lem credential on label hosts is a cookie (§4.3); a listing turns own tabs for apps off |
| ADR-0013 Q4 | Apply for the listing now | Not while own tabs for apps are wanted (§20 D2) |

## Appendix A. Response to the review

**First round** (revision 1 → 2), as revised again in revision 3 where marked.

| Finding | Disposition |
|---|---|
| S1-1 bearer code | **Fixed** (§4): one path for every open, the code bound to the browser (revision 3: a per-open secret and the key instead of a state cookie); the bar always shows whose resource and the account (§7.1); OT-04 |
| S1-2 presence and consent | **Fixed** (§7.3): presence route and indicator, owner's Stop sharing route; OT-24. Disconnect stays unbuilt everywhere |
| S2-1 provenance laundering | **Fixed** (§6): no provenance; the tab's address is always `/`; M-7, M-8; OT-10 |
| S2-2 `none` is not the user's choice | **Fixed** (§6): every non-`/` URL gets the interstitial |
| S2-3 query, fragment, reserved paths | **Fixed** (§3.2, §6); OT-12 |
| S2-4 double-clickjacking | **Fixed** (§6); OT-11 |
| S2-5 terminal shell same-origin with xterm | **Fixed in revision 3** by the `t` shell (§3.1, §9); OT-09 |
| S2-6 copy for guests and downgrades | **Fixed** (§9); OT-15 |
| S2-7 ending a tab session | **Fixed** (§5.3 rule); OT-17 |
| S2-8 4001 means both | **Fixed** (§8): the end reason from the row; OT-17 |
| S2-9 PSL fallback is (A) | **Fixed** (§3.1, §20 D2); ADR-0013 §7.1 pointer |
| S2-10 nginx and CP cookie gate | **Superseded in revision 3**: no cookie on label hosts, so no gate; nginx unchanged |
| S2-11 Strict cookie after cross-site arrival | **Superseded in revision 3**: no cookie; the measurement is gone |
| S2-12 tests that fail without their control | **Fixed** (§16), mutations entries, per-engine clipboard (OT-14) |
| S3-1 Spectre row | **Fixed** (§7.2) |
| S3-2 `targetOrigin` | **Fixed** (§3.2); OT-20 |
| S3-3 one cookie per host | **Superseded**: one row per (parent session, host), re-keyed by each open (§5.1) |
| S3-4 `newTabPage`, `reframe`, API headers | **Fixed** (§3.2, §5.2); OT-21, OT-06 |
| S3-5 shell's files only | **Fixed** (§3.2); OT-22 |
| S3-6 "seconds" for expiry | **Fixed** (§5.3) |
| S3-7 clearing needs the cookie | **Fixed** (§8): an unknown end clears |
| S3-8 partitions and cookies | **Fixed** (§8); OT-18's canaries |
| S3-9 stop rules, bfcache | **Fixed** (§17, §3.3) |
| S3-10 machine notices | **Fixed** (§5.1, §20 D9, the confirm page's banner) |
| S3-11 caps | **Fixed** (§4.2, §5.1); OT-25 |
| S3-12 interstitial path | **Fixed** (§6) |
| S3-13 YAGNI | **Partly taken**: the provenance stamp and the manifest are gone; the interstitial stays; "no paths at all" is §20 D5 |

**Verification of revision 2** (revision 2 → 3).

| Finding | Disposition |
|---|---|
| N-1 `__Host-` against a same-site writer | **Fixed** (§4.1-§4.3, §5.2): the key in `t<core>`'s IndexedDB and a per-open secret bind the open; the tab session's power needs key signatures over single-use nonces (revision 4, R-1); no cookie is set or read on label hosts, so a tossed cookie authorises nothing and "refuse a duplicated cookie name" has nothing to apply to. The account is in the bar. M-10 is informational; OT-04, OT-05, OT-06 |
| N-2 guests' terminal tabs | **Fixed** (§3, §9): every tab shell is on `t<core>`; the terminal document stays on `r<core>` unchanged, so the engine and `term.html` are unchanged; OT-09. No engine change: the engine never parses labels (§12) |
| N-3 one state cookie per host | **Fixed** (§4.3): per-open records in the shell's IndexedDB, nothing shared per host; the intent carries `w`; `tab.exchange_refused` replaces `tab.code_reused` and concurrent opens produce none; OT-28 |
| N-4 `/tab/<label>` | **Fixed** (§4.2 step 4): the label is resolved before any redirect; the confirm page carries the whose mark; OT-04, OT-16 |
| N-5 expiry and clearing | **Fixed** (§5.1, §5.3, §8): expiry checked at the call; `signed_out` written in the revoking transaction; idle and absolute expiry both keep data, for 30 days, then an unknown end clears; OT-17 |
| N-6 presence filtering | **Fixed** (§5.2, §7.3): filtered in the CP; OT-24 |
| N-7 §6's exceptions | **Fixed** (§6): `/` and ADR-0003 §6.2's unattributed `GET`, by name |
| N-8 test gaps | **Fixed**: OT-28 (intent, concurrency), OT-15 (no raise), OT-05 (tossing), OT-24 (filtering) |

**Verification of revision 3** (revision 3 → 4).

| Finding | Disposition |
|---|---|
| R-1 the token is a bearer a socket outlives | **Fixed** (§2 item 2, §5.2): the exchange, `connections`, the socket's `tab.auth` and `revoke` each need a fresh signature by the current key over a single-use CP nonce, with purpose-specific fields; read tokens serve `me` and `presence` only; a socket belongs to its tab session and ends with it. §7.2, §15 say what a stolen token or key gives; §19 corrected; OT-06 |
| R-2 one key per profile | **Fixed** (§4.1, §5.1): a new key at every open; the exchange makes it current and the CP re-keys the row, under one Web Lock; a key and what it opened work only until the next open or its parent session's end (revision 5, R-7); OT-28 |
| R-3 an unburnt code after a forged `#b=` | **Fixed** (§4.2 step 7, §4.3, §15): a land page with no record spends the code before anything else (`no_record`); the remaining window is stated in §15; OT-04 |
| R-4 caps and the harness edge | **Fixed** (§5.2, §12): caps per client address, host, user and tab session, global bounds for memory only; the CP reads no cookie on label hosts whatever arrives; OT-05 asserts that in the lanes and the strip in `bundle-test.sh`; the vectors' `host_regex` and the harness map named; OT-25 |
| R-5 key loss and clearing | **Fixed** (§4.1, §8): the current record lives in `lem-tab` with the key, so they go together and losing them clears nothing; only a record naming a key the CP no longer knows clears; OT-18 |

**Verification of revision 4** (revision 4 → 5).

| Finding | Disposition |
|---|---|
| R-6 a re-key reads as "unknown" and clears | **Fixed** (§4.1, §5.1, §5.2, §8): the row keeps every key it has held; a superseded key gets `rekeyed`, which never clears: the shell re-reads the current record and, if that is superseded too, opens again. "Unknown" is only a key no row has held. Readers hold the Web Lock shared around read, sign and send; a shell without Web Locks refuses to open. OT-18, OT-28 (both races) |
| R-7 what a stolen key opened outlives the re-key | **Fixed** (§4.1, §5.3): the CP records the `jkt` on each tab socket and connection and, on a re-key, closes and revokes those of earlier keys; §7.2, §15 and the R-2 line above say so; §15 also states the forged-`#b=` takeover; OT-28 |
| R-8 per-host nonce cap | **Fixed** (§5.2): stateless nonces (an HMAC over host, time and random bytes), recorded in a spent set only when presented; no per-host or outstanding cap; only per-address rates. A socket accepts only the nonce it sent. OT-25 |
| R-9 signature and endpoint hygiene | **Fixed** (§5.2): field syntax before signing, origin from `Host`, `jwk` checks and own thumbprint, the socket's own nonce, a nonce spent on any attempt, a uniform burn audited only for real codes. OT-03, OT-06 |
| Stale text | §19's thumbprint row restated for per-open keys (`b` mixes in `o`, which never leaves the shell) |
