# ADR-0003: Browser origins, domains and runtime isolation

- **Status:** Proposed, revision 2. It answers `adr-0003-review-1.md`; Appendix A has the
  disposition of every finding.
  *Amended 2026-12-09:* the hosted frames domain is `lemhosted.app`; `lemhost.app` is retired and
  kept registered (§2 item 5, §8.2).
- **Date:** 2026-11-28
- **Deciders:** project owner, architect thread
- **Depends on:**
  - [`PLAN.md`](../reorientation/PLAN.md);
  - ADR-0001: this ADR closes defect 5 and defect 7, and narrows defect 6 to one resource;
  - ADR-0002: the top page holds the session and requests permits; the resource frame owns the
    PeerConnection, whose certificate the permit binds; permits name one resource;
  - ADR-0004: resource IDs, owner-only admission on every SYN, fixed upstreams.

Evidence marks:

- **[V path:line]** means read in Lem's imported runtime at trunk `5909b9b`. These files are
  byte-identical to the upstream pins (bitbang-server `dbad2a7`, bitbang-cli `4d1610a`; see
  `docs/fork/UPSTREAM.md`). Paths are abbreviated as follows:
  - `web/` is `internal/control/web/`;
  - `label.go` is `internal/control/handler/label.go`;
  - `http.go` and `websocket.go` are in `internal/engine/streamtype/`.
- **[M x]** means measured in the P1-A spike, claim x. P1-A ran **Chromium only, in the same-site
  layout** (`lem.test` with `*.lem.test`).
- **[D]** means stated in upstream docs and not checked by Lem.
- **[A]** means assumed. Each one names a browser test (§11.2).

Scope: **ALPHA** covers an owner-only alpha with a terminal on each of two machines and one
published app per machine. **LATER** items are sketched only.

## 1. Context

The fork's browser runtime works as follows.

- **Frames.** A top page frames a connection frame on a label origin. The connection frame holds
  the RTCPeerConnection and registers the service worker. It frames a content frame on the **same**
  origin, where the device's pages render [V `web/connection.js:1-25`, `:439-442`].
- **Labels.** `label = base32(HMAC(secret, uid/target/code))[:16]`. The secret is kept in the top
  page's `localStorage` [V `web/bootstrap.js:637-661`]. The target is guessed from the path, and a
  frame message can rewrite that guess [V `:675-680`, `:961-976`, `connection.js:3944`].
- **Parent host by first dot.** Every component cuts the first DNS label to find the parent host
  [V `connection.js:37-40`, `web/label-sw.js:49`, `label.go:48-61`].
- **Message checks.**
  - Between the top page and the connection frame, both source and origin are checked
    [V `bootstrap.js:736-737`, `connection.js:52`].
  - The content-frame listener checks the source only [V `connection.js:3981`].
  - App script can reach `__bitbang.pc` [V `:4207-4215`].
  - App script can open a stream of any type through `/__bitbang/<type>` [V `:1781-1822`].
- **What the worker does with navigations.**
  - Top-level documents go to the network, which answers with a refusal page
    [V `label-sw.js:552-556`, `label.go:115-117`].
  - Frame navigations are served when attributable to the origin.
  - A navigation without a referrer is served as a GET **with the jar's cookies**
    [V `label-sw.js:619-629`, `:628`].
- **What a label host serves.** Runtime files, and the start page for every other path. It never
  serves device content, so device script cannot register a worker of its own [V `label.go:121-150`;
  M f].
- **The terminal page** is served by the device, and loads xterm.js from jsDelivr with no SRI
  [V `internal/agent/shellweb/static/index.html:6,36-37`].
- **WebSocket SYNs** carry cookies but no subprotocol [V `connection.js:1787-1793`,
  `websocket.go:99,178`]. The shim reports `protocol` as `''` [V `web/ws-shim.js:209`].

**P1-A measured [M], Chromium, same-site only:**

- distinct labels partition cookies, Cache and IndexedDB;
- app script cannot read the top page or install a worker, but **can** reach the PC (claim f);
- the content-listener gap and the routing poison were confirmed in source, not at runtime
  (claim e).

**Lem's own same-origin worker** teaches three lessons [V per `lem-dataplane.md` §3]:

- keep its cookie-jar rules and header tests;
- drop the synchronous parent bridge;
- drop wholesale stripping of the app's CSP.

## 2. Decision

1. **One origin per resource, never per device.**
   - An app gets one origin, `a<core>`. It holds upstream's connection frame, content frame and
     worker, in upstream's topology, applied per resource rather than per device.
   - A terminal gets one runtime origin, `r<core>`. It runs only Lem code and vendored xterm.js, and
     has no worker and no storage but one preference, the font size a pinch chose (§4 table).
2. **Fixed now, because changing them later resets every app's storage** (§3):
   - the label derivation;
   - the `a`/`r` prefixes and the length;
   - the suffix layout;
   - the Host regex.

   They are chosen so that the LATER runtime/content split (§12) changes no app's storage key, as
   long as the split keeps the same suffix and the same PSL status.
3. **Upstream's top↔frame channel, hardened.**
   - Exact source and origin checks on every listener.
   - A per-boundary schema allowlist.
   - Labels computed only from IDs.
   - No routing state, and no frame message that can request a permit, change a label or open a URL.
4. **Worker rules.** These are stated and tested:
   - top-level navigations go to the network;
   - unattributed requests carry no cookies;
   - the keepalive is carried;
   - frames are confined to their own origin;
   - there are no worker scripts other than Lem's.
5. **Domains.**
   - The alpha runs on `lem.gg`: the dashboard at `app.lem.gg`, resources at `*.u.lem.gg`. This is
     the same-site layout, which is also the measured one.
   - A second registrable domain is recommended. It is not yet decided; §8.2 says what it adds and
     which tests should decide it.
     *Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §7.4):* decided: the second registrable domain is **`lemhost.app`**
     (owned). Resource frames move to it from `*.u.lem.gg` after B-4, B-6 and B-8 pass in profile X
     (ADR-0006 §5.3), and before app sharing ships. Publications use a third domain,
     `lemhosted.app` ([ADR-0011](0011-publishing-apps.md) §7.1).
     *Withdrawn in part 2026-12-08 with ADR-0011:* there are no publications.
     *Status 2026-12-06 ([ADR-0013](0013-sharing-apps.md) §14 PR 1):* the move is implemented as configuration (`LEM_ORIGIN_SUFFIX`, [`frame-domain.md`](../operations/frame-domain.md)) and the harness runs cross-site by default; production's move is **pending**.
     *Amended 2026-12-09:* production's frames moved to `lemhost.app` on 2026-12-07, then, with
     own tabs ([ADR-0014](0014-resources-in-their-own-tab.md)), to **`lemhosted.app`** on
     2026-12-09 ([`frame-domain.md`](../operations/frame-domain.md)), the domain the withdrawal of
     publishing freed. The hosted frames domain is `lemhosted.app`. `lemhost.app` is retired: it
     serves nothing and stays registered, because browsers still hold data for its origins (§8.2).
   - Every value is configured. Nothing is derived from the first dot.
6. **Assets and cleanup.**
   - No third-party script.
   - xterm is bundled.
   - Every `frame-ancestors` lists each ancestor.
   - Sign-out tears down every tab before it clears app data.
7. **Compatibility.** The alpha non-goals are published as the supported-app matrix (§10).

## 3. Labels: fixed now

```
core = base32lower( SHA-256( D("lem-origin-v1") ‖ str16(cp_origin) ‖ str16(user_id)
                             ‖ str16(machine_id) ‖ str16(resource_id) ) )[0:20]
app origin       https://a<core>.<origin_suffix>      app_… resources
terminal origin  https://r<core>.<origin_suffix>      trm_… resources
Host regex       ^[ar][a-z2-7]{20}\.<origin_suffix>$  (lowercased, port stripped)
```

**Encoding and inputs.**

- `D()` and `str16()` are ADR-0002 §5. `base32lower` is RFC 4648 lowercase, unpadded; 20 characters
  carry 100 bits.
- `user_id` is the **viewing** user (ADR-0002 `sub`). `machine_id` is assigned by the CP.
  `resource_id` is the ADR-0004 ID.
- Vectors live in `protocol/origin-v1-vectors.json`.

**Properties.**

- **Stable** for a user and a resource: all the inputs are immutable. Machine replacement keeps
  `machine_id` (ADR-0002 §11).
- **No collisions** across resources, machines, users or control planes, since each is an input. A
  rogue machine that copies another machine's engine-chosen resource ID still differs by
  `machine_id`.
- **Prefixes.** `a` and `r` keep the two kinds apart, and the prefix is chosen by resource kind.
- **Room for the LATER split.** An app's future runtime frame would be `r<core of that app>`. That
  host is unused today and cannot collide with a terminal's, because resource IDs differ. The app's
  storage stays on `a<core>`.

**Not secret.** Anyone holding the IDs can compute a label; a hostile upstream that runs as the
owner can read them from the engine's state. These controls make secrecy unnecessary, and each has
a test:

- top-level navigations go to the network (§6.1, O-08);
- unattributed requests carry no cookies (§6.2, O-09);
- `frame-ancestors` lists every ancestor (§9.2, O-10);
- receivers check both source and origin (§5, O-04, O-05).

Labels appear in DNS and SNI. Certificate Transparency sees only the wildcard.

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §7.4, [ADR-0011](0011-publishing-apps.md) §6.1):* a grantee's frame for a shared app is labelled with
the grantee as the viewing user, as this section already provides. Publication origins on
`lemhosted.app` are not labels: they are named by the owner or random, never derived from IDs, and
the label regex never matches them; the CP refuses overlapping configuration (ADR-0011 P-21).
*Withdrawn in part 2026-12-08 with ADR-0011:* the shared-app labelling stands; there are no
publication origins.

*Amended by [ADR-0014](0014-resources-in-their-own-tab.md) (accepted 2026-12-07):* a third prefix,
`t<core>`, names a resource's top-level tab shell, never a frame origin; the CP's Host regex
becomes `^[art]…` (ADR-0014 §3, §12).

## 4. Topology and custody

```
tab https://app.lem.gg/…                         D   session cookie, signaling WSS, permits
├─ iframe https://r<t>.u.lem.gg/__bb/term        R_t terminal: certificate, PC, xterm
└─ iframe https://a<a>.u.lem.gg/__bb/start       A   connection frame: certificate, PC, SWSP
   └─ iframe https://a<a>.u.lem.gg/<path>        A   content frame (app documents)
                                                     + worker /__bitbang__/label-sw.js and cookie jar
```

| Origin | Holds | Never holds |
|---|---|---|
| `D` (`cp_origin`) | The session cookie; the signaling WSS; per connection the permit, host key, `cid` and the expected `fp_B` (ADR-0002 §3); its list of app labels opened in this profile (§9.4) | An RTCPeerConnection or RTCCertificate; host-supplied HTML or script; terminal or app bytes; a worker |
| `A`, per app | A fresh certificate per connection, never persisted (ADR-0002 App. B); the PC and SWSP; the app's documents; the worker and jar | The session, permit or host key; anything belonging to another resource |
| `R_t`, per terminal | A fresh certificate, the PC, SWSP and xterm; in `localStorage`, one preference: the font size a pinch chose (`lem.term.font.v1`, a number checked on read; 2026-12-03) | The session or permit; host-supplied script; a worker; any other storage |

**Terminals stay off `D`.**

- A terminal frame types into the owner's shell. If compromised, it has **code execution as the
  owner on that machine**.
- It also parses hostile bytes routinely: anything the shell prints.
- On `D`, a bug in that path would reach the session that mints permits for every machine.
- In `R_t`, it reaches that one terminal's connection. It could exfiltrate through a second
  RTCPeerConnection, because CSP does not govern WebRTC.
- One origin per terminal: same-origin sibling frames can script each other.

**Sandbox and `allow`.** No frame gets `allow-top-navigation*`.

| Frame | `sandbox` | `allow` |
|---|---|---|
| `R_t` | `allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox` | `clipboard-write` |
| `A` connection frame, and its content frame | `allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals` | `clipboard-write; fullscreen` |

- **Dropped from upstream:** camera, microphone and clipboard-read [V `bootstrap.js:592`].
- **`allow-modals` and `fullscreen`** enable `prompt()` and fullscreen phishing. That is listed in §7.

**Several tabs.** Two tabs on one app means two connection frames in one origin.

- The worker picks the connection frame per request: connected first, then focused, then visible
  [V `label-sw.js:674-690`].
- A request from one tab can therefore ride the other tab's PC, and fails if that tab closes
  mid-request. The next request picks the remaining tab.
- There is no security consequence: it is the same user and the same resource. Tagging requests by
  tab is LATER.

*Amended 2026-12-04 ([ADR-0011](0011-publishing-apps.md) §6.2):* a visitor to a publication has no `D`: the bootstrap that holds
the connection and the app's frame share one origin, `https://<name>.lemhosted.app`. This layout
applies to `lemhosted.app` only.
*Withdrawn 2026-12-08 with ADR-0011:* there are no visitors or publications; §4 holds as
written. (ADR-0014 reuses the page design for own tabs; that stands on its own.)

## 5. Messages

**Rules for every window listener:**

- It accepts a message only if `event.source` is the one expected window **and** `event.origin` is
  the one expected origin. Both expected values come from configuration (§8.4) and §3, never from
  the message, the first dot or storage.
- The message is `{v:1, t, …}`. An unknown `t`, an unknown own key (`__proto__` included) or a wrong
  type drops it. So does any `event.ports` the type does not expect.
- Sizes are capped.
- Sends name an exact `targetOrigin`.
- No message causes a permit request (ADR-0002 N-30).

**Top ↔ frame** (`D` ↔ connection frame or `R_t`). Upstream's vocabulary is tied to the RSA proof,
the PIN, routing and `open`, all of which ADR-0002 deletes. It is replaced by this table:

| Dir | `t` | Fields; when accepted |
|---|---|---|
| D→F | `init` | `kind`, `user_id`, `machine_id`, `resource_id`, `upstream` (app only: `{port, family}` from ADR-0004 inventory). Once. The frame recomputes `core` and does nothing unless it equals its own host |
| D→F | `prepare` | The frame makes a new certificate and reports `fp` (ADR-0002 §9) |
| D→F | `offer` | `cid`, `sdp` ≤ 64 KiB, `ice_servers` ≤ 8, `transport`. Sent only after `D` has verified `HP` |
| D→F / F→D | `ice` | `cid`, `candidate` ≤ 2 KiB, at most 100 per `cid` |
| D→F | `close` | `cid`, `reason` (enum) |
| F→D | `ready` | `build`. On a mismatch `D` reloads that frame once |
| F→D | `fp` | `fp_B`. Accepted only while `D` is awaiting it, after **its own** decision |
| F→D | `answer` | `cid`, `sdp`. `D` checks that the answer's fingerprint equals `fp_B` |
| F→D | `state` | `cid`, `s` (`open`\|`closed`\|`failed`). Display only. It never triggers a reconnect |

*2026-12-12 (ADR-0015 §6.7, step 5):* plus `focus_out` (F→D, no fields): a terminal's pane-mode
chord, taken from terminal frames only and only from the one holding the keys by `D`'s give. The
whole list is `docs/protocol/messages.md`.

**Reconnects** are `D`'s decision only: a click, or a CP-relayed host close. They are capped at
3 per resource per 5 minutes (ADR-0002 N-30).

**What `D` displays.** `D` draws the resource chrome outside the frame. It shows no frame-supplied
title, icon or location, with one exception, *accepted 2026-12-10:* a terminal frame's `title` on
the user's own machines only, never on a terminal shared with them, last on its tab (or, with
panes, in its pane's header) in a style of its own, cleaned and cut to 120 bytes (ADR-0015 §6.7,
§10).

**A frame does nothing at top level.**

- A top-level load gets the network refusal page [V `label.go:115-117`].
- The frame script also does nothing when `window.parent === window` [V `connection.js:4226-4242`].
- Without an `init` from its parent with origin `D`, the frame never acts.

*Amended by [ADR-0014](0014-resources-in-their-own-tab.md) (accepted 2026-12-07):* a frame also
accepts its parent at `https://t<own core>.<suffix>`, the top-level tab shell on deployments whose
frames are cross-site; app `init` gains `path?` (ADR-0014 §3.2).

**Connection frame ↔ content frame** (same origin):

- Only the `ws_*` vocabulary of `ws-shim.js` remains. It is accepted only with
  `event.source === contentFrame.contentWindow` **and** `event.origin === location.origin`. That
  closes defect 5's gap.
- `bb-navigate`, `bb-open-cap`, `bb-open`, `bb-location`, the magic `/__bitbang/` path and the
  `__bitbang` global are deleted.

**SYNs** are built by the frame from its own state: `{type, resource:<own id>, …}`.

- An `http` SYN uses the content's method, path and filtered headers.
- A `websocket` SYN uses its pathname and headers: `cookie` from the jar, `origin` (the app's
  own origin, under §6.2's `Origin` rule), and `sec-websocket-protocol`. The selected subprotocol is returned (ADR-0004 §6.3, as amended).
- Paths must start with `/` and contain no CR, LF or whitespace.
- The host's per-SYN admission is the independent second layer.

Because app script shares the connection frame's origin, these checks bound only **other** origins.
§7 states what app script itself can do.

## 6. Worker rules (`label-sw.js`, kept and amended)

### 6.1 Top-level navigation

**Rule.** A navigation whose destination is `document` always goes to the network, never to the
jar or to a connection. The network answers with the static refusal page, which runs no script
[V `label-sw.js:552-556`, kept].

This is what keeps a top-level window on `A` from rendering the app with the user's cookies. It
matters most in the same-site alpha layout, where the top-level and embedded partitions are the
same.

*Amended 2026-12-04 ([ADR-0011](0011-publishing-apps.md) §6.2), on `lemhosted.app` only:* a top-level navigation is answered
with the publication's bootstrap, not the refusal page; the worker sends `/__lem/*` to the
network; `X-Frame-Options` and `frame-ancestors` are rewritten for the one same-origin content
frame. Label hosts (`*.u.lem.gg`, later `lemhost.app`) keep this rule unchanged.
*Withdrawn 2026-12-08 with ADR-0011:* nothing is served on `lemhosted.app`; the rule
above holds as written, with ADR-0014's amendment below.

*Amended by [ADR-0014](0014-resources-in-their-own-tab.md) (accepted 2026-12-07):* `a` and `r`
hosts keep this rule; a third kind, `t<core>`, serves only Lem's tab shell to a top-level
document, which shows any path but `/` on an interstitial before the app sees it (ADR-0014 §3.2,
§6).

### 6.2 Attribution

A frame navigation or request is attributed when either holds:

- its `clientId` is a client of this worker;
- its referrer origin is this origin [V `:619-627`].

What follows from attribution:

- **Unattributed requests:** GET only, **with no cookies** and with no `Origin` (the frame
  synthesises none; the engine forwards a request without one as it is, rule 4 below). This changes
  upstream's cookie-carrying fallback [V `:628`]. *Amended (browser runtime review 1):* this bullet
  said `Origin: null`. A `clientId` the browser gives that is not this worker's client is foreign,
  and the referrer is then not consulted; a referrer attributes only if it names a window this
  worker controls, and never a document the worker served with a CSP `sandbox` lacking
  `allow-same-origin`; such a document also gets `form-action 'none'` added, because Firefox trims
  its referrer to the bare origin (O-21).
- **Attributed non-GET requests** carry `Origin: <this app origin>`, the worker's own origin. The
  browser never shows the worker the real `Origin`. The engine then rewrites that exact value to the
  upstream's own origin, because apps with their own CSRF checks expect their own origin (the
  `Origin` rule below).
  - *Amended by the architect's ruling on ADR-0004 review 1.* This bullet used to have the worker
    send the upstream's literal authority itself. Under the rule below the engine would refuse that
    value as foreign, so the worker sends its own origin instead.

**The `Origin` rule** (architect's ruling, ADR-0004 review 1). It is applied by the engine
(`loopback.Upstream`) to every `http` and `websocket` stream:

1. **The app's own origin.** The engine computes it with §3 from its own configuration (cp_origin,
   origin suffix, scheme, port), the lease's verified principal and the lease's single resource. It
   is never taken from the stream open or from anything the browser sends.
2. **Rewrites.** An `Origin` that is exactly that origin is rewritten to the upstream's own origin,
   `http://<literal address>:<port>`. So is the origin part of a `Referer` that is exactly that
   origin, or that origin followed by `/`. Only exact matches are rewritten.
3. **Refusals.** For unsafe methods (anything other than GET, HEAD and OPTIONS) and for WebSocket
   upgrades, a request whose `Origin` is present and different is **refused** before it reaches the
   upstream. That includes `null` and another Lem app's origin. The browser gets a 403. A request
   carrying `X-HTTP-Method-Override`, `X-Method-Override` or `X-HTTP-Method` is unsafe whatever its
   method, because Express, Rails and Laravel act on those headers (review 2).
4. **Pass-through.**
   - A GET, HEAD or OPTIONS request with a foreign `Origin` (for example an unattributed
     `Origin: null` GET) is forwarded with `Origin` unchanged.
   - A request with no `Origin` is forwarded as it is.
   - `Sec-Fetch-*` is left untouched.

Why this is safe:
- The rewrite fires only for requests this app's own documents made.
- Other origins' requests go through their own workers or the network, never through this
  connection.
- Navigations are never forwarded (§6.1).

The refusals are defence in depth for upstreams, typically dev servers, that have no CSRF check of
their own. Tests: `internal/engine/resources/internal/loopback` `TestOriginRule`,
`TestOriginRuleWebSocket` (gorilla's default same-origin check passes through the engine), and
`internal/engine/resources` `TestOriginComputedFromLeaseResource`.

**Firefox cost.** Firefox gives navigations an empty `clientId` [V `:606-607`]. Apps that suppress
same-origin referrers (`<meta name=referrer content=no-referrer>`, or internal `rel=noreferrer`
links) therefore lose cookies on navigation in Firefox, and appear logged out. That is a listed
limitation (§10, B-12), with shim-issued navigation tokens as the LATER fix.

### 6.3 Keepalive (carried)

While a request is in flight, the connection frame posts `keepalive` every 10 s
[V `connection.js:407-410`, `:1417-1426`]. Each post holds the worker for 25 s
[V `label-sw.js:141`, `:156-166`].

Firefox stops a quiet worker within about 45 s, and a streamed response then ends short. That
comment is upstream's. The `alive` message and the session-cookie sweep are kept
[V `label-sw.js:631-666`].

### 6.4 Frame confinement and external `Location`

- **The rule.** The connection frame's CSP has `frame-src 'self'`, so the content frame can never
  leave `A`. That holds for its own navigations, for redirects, and for an external popup holding
  `opener`. It also stops tabnabbing the framed area with a fake page.
- **External redirects.** A response with a cross-origin `Location` is turned by the worker into a
  small page with an "open in a new tab" link. A `Location` equal to the upstream's literal
  authority is rewritten to a path.
- **External links.** The shim retargets cross-origin `<a>` elements to `_blank` with `noopener`.

### 6.5 Only Lem's worker

- **No worker of the app's own.** The label host serves no app content [V `label.go:121-150`], and
  a worker script must be JavaScript, which the start page is not.
- **Refused script requests.** The host also refuses a request with `Service-Worker: script` for any
  path other than exactly `/__bitbang__/label-sw.js` with no query [A B-10].
- **Scope check.** On activation, the worker unregisters itself unless its scope is `origin + "/"`.
- **Never from cache.** The worker never serves runtime code from Cache.
- **Deleted from upstream:**
  - device UI files cached from the device [V `label-sw.js:586-590`, `:738-765`];
  - plugin files on label hosts [V `label.go:126-131`];
  - `config`/`debug`/eruda taken from any client [V `label-sw.js:154-176`, `:1083-1085`].
- **Versioning.** The build-stamped `no-cache` worker, `skipWaiting` and `clients.claim` are kept
  [V `label-sw.js:44-45`].

## 7. Residuals

**Hostile script in an app's own origin (all engines, v1).** This is ADR-0002 §12's hostile-frame
residual, unchanged. The script shares the connection frame's realm, so it can:

- **Use its own resource.** It can drive the PC and SWSP, within the permit's single `app.open`
  scope.
- **Relay the connection outside.** On a legitimate `prepare`, it can substitute an external
  `fp_B`, and relay the connection while the tab is open, plus ≤ 300 s.
  - It can provoke a reconnect by closing its own PC. That is bounded by the 3-per-5-minute cap.
  - It can also proxy its own upstream for an outsider using plain `fetch` while the tab is open.
- **Read and rewrite everything in its origin:** the jar, HttpOnly cookies included
  [D `device-origins.md:323-327`]; Cache; IndexedDB.
- **Read the PC's stats**, which include the host's ICE addresses.
- **Spoof UI inside its frame**, including `prompt()` and fullscreen. `D` never asks for credentials
  inside a resource area; re-authentication is always a top-level IdP redirect.

What it **cannot** do:

- reach `D`, `R_t` or another app (same-origin policy; [M f], Chromium, same-site);
- open another stream type, or a stream to another resource (frame-built SYNs, host admission);
- request a permit by message, or change a label;
- install its own worker;
- get the app rendered at top level with cookies **by navigation** (§6.1);
- send cookies to the user's other apps (§6.2).

The deletions of `__bitbang.pc` and of the magic path remove invitations, not capabilities: the
PC stays reachable through the shared realm.

**A top-level realm on its own origin.** App script can call `window.open('')`. That gives it an
`about:blank` popup with the app's origin, at top level and outside every `D` tab, where it can run
code. §6.1 governs navigations only, and does not stop this.

- **Same-site layout (the alpha):** that window shares the embedded app's storage partition. It can
  therefore write the jar, IndexedDB and `localStorage` back after sign-out clears them.
- **Cross-site layout:** it lands in an empty first-party partition.
- **Impact:** only that app's own data, and only for the same user.

**Untrusted documents an app sandboxes, on Firefox** (browser runtime reviews 1 and 2). An app may
serve untrusted HTML (an upload, a notebook output) with a CSP `sandbox` lacking
`allow-same-origin`, so that the HTML runs in an opaque origin. Such a document, inside the app's
frame on Firefox, can make a **GET** navigation that the worker attributes and sends **with the
app's cookies**:

- **Why:** Firefox gives navigations no `clientId`, and sends this document's referrer trimmed to
  the bare origin (`https://a<core>.<suffix>/`), even when the document asks for `unsafe-url`
  (measured, O-21). That is indistinguishable from a real page of the app at `/`, and an app served
  at `/` (every single-page app) makes "a page at `/` is open" the usual case, not a rare one.
- **What it cannot do:**
  - **read the response:** navigating itself replaces the document, and a child frame of it is
    refused by `frame-ancestors 'self'`, because an opaque ancestor is not `'self'`;
  - **submit a form:** the worker adds `form-action 'none'` to every document it serves with such a
    sandbox, so no POST leaves it (without Lem, that POST would carry `Origin: null` and no
    SameSite cookies);
  - **name itself as referrer:** the worker never accepts a referrer naming a URL it served with
    such a sandbox, nor any referrer past a foreign `clientId`.
- **What is left:** blind GET-CSRF and load timing, as any site gets from a top-level link carrying
  Lax cookies. Review 2's probe (`location.href` to the app) arrived with no cookies, so it may be
  narrower than this; link clicks and meta refresh were not probed.
- **Why the tighter fixes do not work:**
  - a `Referrer-Policy: no-referrer` on such documents is overridden by the document's own `<meta>`;
  - treating every bare-origin referrer as unattributed would sign every app at `/` out on Firefox;
  - only per-navigation tokens (§12, LATER) tell the two apart.

Chromium and WebKit are not affected: Chromium's navigation from that document carries nothing
attributable, and WebKit sends it past the worker to the network, where the CP refuses it.

**Pastejack.** An app's `copy` handler can put text on the clipboard that the user then pastes into
a terminal on another machine. Multi-line paste confirmation is LATER. The terminal's own copy
(`term.js`, 2026-12-03) writes what xterm's `getSelection` returns for the selected cells, so text a
program drew there concealed (SGR 8) or in the background's colour is copied with the rest; the
touch Copy copies nothing if those cells changed after the selection was made.

**Program copy (OSC 52, 2026-12-04).** A program's own copy (herdr's copy on select, neovim's `"+y`)
may write the device's clipboard when it reaches the frame, on these conditions together (`term.js`
`programCopy`, the dashboard's `runtime/program-copy.ts`):

- the user allowed programs on that machine to copy, in this browser, with a click in the
  dashboard's own chrome (the question over the pane, or the machine's page). The frame cannot
  grant itself: it can only ask (`copy_ask`, no text), and it takes the decision (`init.copy`,
  `copy`) only from its parent at `D`'s origin, as it takes every message (§5). The decision is
  removed at sign-out;
- the frame is focused and shown, and the user pressed a key, pressed or released a button, or
  lifted a finger in it within the last 3 s (a drag's release, the report's round trip and the
  program's answer fit). The window bounds when, not who: anything printed in that terminal
  meanwhile can write, a `tail -f`, a `cat` of a file, another pane of a multiplexer, or a host
  the user connected to from it;
- the text is strict base64 of at most 100 KB of UTF-8, then cleaned as text to paste: line ends
  as LF, no C0 control but TAB and LF, no DEL or C1 (the 8-bit CSI among them), no bidi
  embedding, override, isolate or mark (U+202A-202E, U+2066-2069, U+200E-200F, U+061C), and no
  zero-width space (U+200B); the zero-width joiner and non-joiner (U+200D, U+200C) stay, as emoji
  sequences and Persian and Indic text need them and they reorder nothing;
- at most one write every 250 ms (the last one waiting wins); a write held for that is checked
  again as it goes (the machine still allowed, the frame still focused and shown); every write
  shows "Copied by a program in this terminal" (`role="status"`);
- the question's buttons take nothing until 800 ms after the later of the question appearing and
  the last press (any press in the dashboard, which is where a lure's clicks on Allow's place land
  once the question is up, or focus moving into a frame), and a click counts only when its press
  began on the button while armed: a program cannot time a "double-click here" or a "keep
  clicking here" onto Allow. Allow writes the copy that asked, and only if no other came while
  asking;
- the question appears only once a copy has reached a frame for that machine in this browser, and
  the machine's setting (Ask first, Allowed, Off) only once its engine said in a terminal's SYN
  reply that it carries copies (`copy_supported`, which grants nothing), or a copy asked: no
  setting promises what the engine does not deliver. Off answers a frame's ask with no, shows no
  question, and makes the frame's terminal SYN decline copies (below). Not now holds for the page
  only.

What this allows once a copy reaches the frame: anything printed in a terminal on an allowed
machine, including hosts connected to from it, can replace the clipboard, visibly, while the user
is using that terminal. What stays impossible: reading the clipboard (no `clipboard-read` in
`allow`; an OSC 52 query is never answered by the frame), a write for a machine not allowed, a
write while the user works elsewhere (another pane, another tab, another app) or long after their
input, and a silent write.

**How a copy leaves tmux: the engine carries it (2026-12-04).** Every Lem terminal runs in the
engine's tmux, which keeps `set-clipboard off` (`tmux.conf`), and must: with it on, tmux would
forward a program's copy but also keep it as a paste buffer and answer any pane's OSC 52 query from
its newest buffer (server-wide). A query needs only to reach pane output: the far end of an `ssh` or
`mosh`, a container, a sandboxed process or a serial console in another Lem terminal could read
what was copied in this one, with no access to tmux's socket. A `pane-set-clipboard` hook that
deletes the buffer does not close it: the hook is queued and runs after the event loop's turn, and a
pane that floods queries read 70 to 350 copies' texts out of 300 made in another pane, on tmux 3.2a
(Ubuntu 22.04, AlmaLinux 9), 3.3a and 3.5a (measured in containers, 2026-12-04). So the option
stays off on every version (`TestTerminalCopyQueryUnanswered`, SECURE), and the engine carries a
program's copy out of tmux by another path (implementation notes §C, "Program copy through the
engine"):

- while a terminal has at least one attachment admitted under `terminal.attach` that takes copies,
  the engine reads the raw output of the panes of the window that terminal's session shows (a
  pane's bytes verbatim, before tmux parses them) through tmux's `pipe-pane -O`, never as a tmux
  client: no control-mode client is ever attached (amended 2026-12-05; v0.1.5 to v0.1.6 ran one,
  and tmux 3.2 to 3.6 crash on control clients three ways, each taking every session:
  implementation notes §C, "Program copy without control mode"). tmux 3.2 or later (the versions
  measured, 3.2a to 3.8); on an older tmux the engine carries no copies and does not advertise
  them. Each pipe's command is fixed but for the path of a FIFO the engine made in its own runtime
  directory (`%t/lem/copy/` on Linux, under the engine unit's own `RuntimeDirectory`, never
  lem-tmux's, which systemd deletes whenever that unit stops; `~/.local/lib/lem/run/copy/` on
  macOS), `0700`, checked at every watch's start and made again if it is gone: `[ -p FIFO ] &&
  exec 3<>FIFO >FIFO && exec 3<&- && exec cat`. It writes only to a FIFO, and never waits for a
  reader (the read-write open never blocks, and is closed before `cat` runs): with the engine
  gone, `cat` dies at its first write and tmux closes the pipe, where a command waiting in its open would have tmux
  hold the pane's output for it without bound. tmux expands formats in a pipe's command, so
  nothing else goes in, and the path may hold only `[A-Za-z0-9/._-]` (a path with anything else
  carries no copies). A process of the user's can write that FIFO, any pane's, but it can as well
  write any pane's terminal (`/dev/pts/N` is the user's), whose output tmux then reads: what the
  engine reads there is no more trusted than a pane's output, and it takes only what it takes from
  the output (below), under the same checks. The engine opens a pipe only on a pane that has none,
  in one tmux command with the check (`if-shell -F '#{?pane_pipe,,1}'`), and marks it with a token
  of its own (the pane option `@lem-copy`, set in the same command); it closes only a pipe that
  still carries its token, and so never replaces or closes a pipe the user opened (that pane's
  copies are not carried while the user's pipe is there). The token comes off the pane as soon as
  the engine's pipe ends, whoever ended it, so a pipe the user opens there is never taken for the
  engine's. Where someone else closed the engine's pipe (the user's own `pipe-pane -o` does, when
  a pipe is there), the engine opens none on that pane for 30 s, so the user's next `pipe-pane -o`
  opens theirs. The tokens the engine's live watches hold are the engine's: a pipe that carries any
  other is an earlier engine's (or one whose open or close tmux ran after the engine gave up on
  it), and the next watch, and the engine at its start and at each reconciliation (every 30 s),
  close it. Two terminals whose sessions show the same window (`link-window`) leave each other's
  pipes be: the one that opened a pipe there carries its copies. Of two engine processes of one
  user, only the one that holds the FIFO directory's lock runs program copy; the other's
  attachments are told `"copy": false`, as they are when the directory is not usable. One gap
  remains: a `pipe-pane` of the user's over the engine's pipe, in the milliseconds before the
  engine's reader sees its pipe end, still carries the engine's token, and a close the engine
  sends then closes it;
- it reads the panes only around a user's input: for 4 s after each input an attachment that takes
  copies writes (the frame's 3 s and a second for the network; a mouse report of motion or the
  wheel does not count, as it does not in the frame), an attachment's arrival counting as one. A
  watch started again (the last typist gone, or after it failed) waits for the next input.
  Otherwise the pipes are closed: tmux holds what a pipe's reader has not read without bound, so
  they are open only while read. A copy read from a pipe the engine is closing, or once the window
  has passed, is dropped, whether or not tmux has closed the pipe yet; a reader still reading
  500 ms after its pipe's close (tmux did not run it) is ended by the engine, and the pipe's `cat`
  dies at its next write. An input that finds the pipes closed opens them, and waits for tmux
  (300 ms at most; an open is about 3 ms) before it goes to the terminal: tmux writes a pane's
  output to a pipe from the moment `pipe-pane` returns. While the pipes are open, the panes of the
  window shown are listed again 250 ms after an input (once for the inputs meanwhile), so a split
  or a window an input made or chose is read from then on, and a pane no longer in the window
  shown (another window chosen, the pane moved elsewhere) loses its pipe;
- from that output it takes OSC 52 sets only, `ESC ] 52 ; <targets> ; <base64>` ended by BEL or
  `ESC \`, with one bounded scanner per pane: targets the frame takes (empty, or naming the
  clipboard, the selection or cut buffer 0), strict base64 of at most 100 KB of UTF-8. A query
  (`?`) is never taken, nothing else of a pane's output goes anywhere by this path, and a set
  inside a DCS (the passthrough wrapper) is not taken;
- a set is carried only from a pane the terminal's viewers see: one in the session's current
  window, not hidden by another pane's zoom (one `list-panes -t =lem-<id>: -F '#{pane_id}
  #{pane_active} #{window_zoomed_flag}'` per copy, within the rate below). `status` is off, so a
  window made with prefix-c is invisible: without this, a background `ssh` or `tail -f` there could
  replace the clipboard while the user types in the window shown, more than tmux's own
  `set-clipboard` would carry. The window shown at the check decides: a copy made just before the
  user switches away is dropped, one made just before they switch to its window goes;
- each set is put into the output of that terminal's open attachments that take copies, and of no
  other attachment, terminal, session or user, as `ESC ] 52 ; c ; <base64> BEL`, at a point where
  the frame's parser is in its ground state (the engine follows the output with a port of the
  frame's own parser, xterm.js 5.5.0's transition table and UTF-8 decoder, tested against the
  vendored copy): the frame's rules above then decide, as for any OSC 52 it parses;
- an attachment takes copies unless its SYN says `"copy":false`, which the frame sends when this
  browser has program copy Off for the machine (the machine's page: Ask first, the default;
  Allowed; Off). Ask first must take them, since the question appears only when a copy reaches the
  frame; one constant in the frame (`WATCH_WHEN_ASKING`) makes program copy opt-in instead, Allowed
  alone taking copies. The engine says it carries copies in its SYN reply (`"copy":true`), and the
  dashboard shows the machine's setting from then on;
- nothing is kept: with no attachment that takes copies there is no watch (an attachment that
  ends, by FIN, stop or the lease's revocation, leaves the watch at once), and a copy made then is
  gone; a copy
  that cannot go in within 1 s (the output mid-sequence that long), or that finds an attachment's
  unread output over 1 MiB, is dropped;
- bounds: four copies a second per terminal (a burst of four); 64 pipes per terminal; 64 panes and
  1 MiB of base64 in progress per terminal.

tmux itself still forwards, stores and answers nothing. On tmux before 3.3 (Ubuntu 22.04 and
AlmaLinux 9 ship 3.2a) DCS passthrough is always on, so a program that wraps its OSC 52 in `ESC P
tmux; ... ESC \` (as some do when they see `$TMUX`) reaches the frame through tmux too, a set and a
query alike, and only the clients attached to that terminal (measured: the wrapped set and query
reached the client of that session, not one attached to another session, and tmux kept no paste
buffer). The engine does not take the wrapped form, so such a copy arrives once, and the frame never
answers the query. From 3.3 (Debian 12's 3.3a, 3.5a) `allow-passthrough` is off by default and Lem
leaves it off. The residual pastejack: text a hostile program on an allowed machine put there is pasted into a terminal on
another machine. A paste into a Lem terminal is inert as an escape (ESC removed, the bracket
kept), but a multi-line paste still runs each line at a shell prompt: multi-line paste
confirmation, LATER until now, is recommended next.

**A compromised `R_t`** (a Lem bug or an xterm bug) has owner shell on that machine. It has no
access to `D` or to other machines.

**Process isolation:**

- **Same-site layout:** apps and terminals may share a process with `D`, which exposes them to
  Spectre-class reads.
- **With a second domain:** separation from `D` on desktop Chromium and Firefox. Not guaranteed on
  WebKit or on Firefox for Android.
- **Between apps:** only with a PSL listing (LATER).

## 8. Domains, DNS and TLS

### 8.1 Alpha and Lem Cloud now: `lem.gg` only

| Name | Serves | Certificate |
|---|---|---|
| `app.lem.gg` | Dashboard, CP API and signaling (`cp_origin`) | Ordinary |
| `*.u.lem.gg` | Resource origins, served by the CP binary through Host routing [V `cmd/lem-control/main.go:228`] | One single-level wildcard, DNS-01 |
| `turn.lem.gg` | coturn (ADR-0001) | Ordinary |

**Same-site consequences, and their controls.**

- **CSRF.** `D`'s `SameSite=Lax` session cookie is sent on requests that apps make to `D`. The
  controls:
  - ADR-0002's `Origin` rule for cookie-authenticated non-GET requests and WSS (N-04);
  - `D`'s API rejects `Sec-Fetch-Site: same-site` and `cross-site` on non-document routes;
  - `D` sends `Cross-Origin-Resource-Policy: same-origin`.
- **Top-level equals embedded** for storage partitioning, hence the §6.1 rule.

**Cookie flooding.** An app can set native cookies with `Domain=lem.gg`, using the native
`document.cookie` setter (about 180 of 4 KB in Chrome). They are then sent with every request to
`D` and to every label. A server with an 8 KB header limit then fails every page, terminals
included. Mitigations by layout:

| Layout | Who can be flooded | Mitigation |
|---|---|---|
| Same-site (alpha, self-host minimum) | `D` and every label | Every server accepts request headers up to 1 MB and ignores cookies it does not use (Go's default `MaxHeaderBytes`; nginx needs `large_client_header_buffers`); the CP reads only `__Host-lem_session`. Label hosts strip `Cookie`. `https://app.lem.gg/__lem/clear-cookies` returns `Clear-Site-Data: "cookies"` for recovery |
| Second registrable domain | Labels only; `D` is out of reach | The same label-host rules |
| Domain on the PSL | Nobody, across labels | — |

`__Host-lem_session` cannot be shadowed through `Domain` in any layout. **It can be evicted,
though.** Browsers cap cookies per registrable domain, so about 180 cookies planted on `lem.gg` can
push the session cookie out. That logs the user out: a sign-out denial of service in the same-site
layout. A second registrable domain is the only fix.

### 8.2 What a second registrable domain adds (recommended, not decided)

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §7.4, §14 item 3):* decided: **`lemhost.app`**, already owned. The B-4,
B-6 and B-8 measurement below still gates the move (ADR-0006 §5.3), and the move gates app sharing.
*Status 2026-12-06 ([ADR-0013](0013-sharing-apps.md) §14 PR 1):* the move is implemented as configuration (`LEM_ORIGIN_SUFFIX`, [`frame-domain.md`](../operations/frame-domain.md)) and the harness runs cross-site by default; production's move is **pending**. The harness automates B-4, B-6 (reload and browser restart) and B-8 where a browser can be
put in the mode (Chromium with third-party cookies blocked, Firefox Strict) on Chromium, Firefox and
WebKit (`e2e/tests/specs/frame-site.spec.ts`); iOS, private windows and Brave stay by hand.
The move's residual: sign-out (§9.4) cannot clear what the old-suffix origins kept, app session
jars included, because nothing serves those hosts after the move to load `/__bb/clear` from
([`frame-domain.md`](../operations/frame-domain.md), "What users notice").
*Amended 2026-12-09:* production moved its frames on 2026-12-07 (`*.u.lem.gg` → `*.lemhost.app`)
and again on 2026-12-09 (`*.lemhost.app` → `*.lemhosted.app`, with own tabs). The second move has
the same residual on `*.lemhost.app`: what browsers hold for those origins is unreachable, and
sign-out cannot clear it. `lemhost.app` therefore stays registered and serves nothing, so that
nobody else can ever serve those origins and read it; its records are removed after a renewal
cycle, the CAA last (`frame-domain.md`, "Afterwards: retiring a frames domain").

**Gains:**

- `A` becomes cross-site to `D`, so the session cookie is not sent on requests that apps make;
- cookie flooding cannot reach `D`;
- process separation from `D` on desktop Chromium and Firefox;
- top-level and embedded storage become different partitions (B2 becomes moot).

**Costs:**

- frames become third-party. Partitioned workers and storage in a third-party context have not been
  measured on any engine;
- moving the suffix later resets every app's jar, so decide before public sign-up.

**Tests that should decide the purchase**, each in profile X (cross-site):

- **B-4:** worker registration and control in a cross-site frame;
- **B-6:** persistence of the jar and IndexedDB, including WebKit ITP;
- **B-8:** private and strict modes;

each on WebKit (macOS and iOS), Chrome with third-party cookies blocked, Firefox Strict and Brave.

### 8.3 Self-host minimum

- **Names and certificate.** One dashboard host plus a dedicated suffix: `*.u.<domain>`, or the
  dashboard host itself. One certificate with `<dashboard>` and `*.<suffix>`, which needs DNS-01.
- **Labels are single-level only.** A wildcard covers one level.
- **LAN-only deployments** use the owner's own CA.
- **Weaker properties** are those of §8.1: same-site CSRF exposure carried by the controls, cookie
  flooding, process sharing.
- **Front end:** pass `Host`; strip `Cookie` on label hosts; 1 MB header limits.

### 8.4 Configuration, runtime host, development and harness

**Configuration.**

- The CP reads `LEM_PUBLIC_ORIGIN` (= `cp_origin` = the dashboard origin), `LEM_ORIGIN_SUFFIX`,
  and optionally `LEM_ORIGIN_PORT`.
- **Startup refuses:**
  - a suffix that is itself a public suffix;
  - a dashboard host that matches the label regex.
- *Amended 2026-12-06 ([ADR-0013](0013-sharing-apps.md) §14 PR 1, review frame-domain-move-1
  S2-2, frame-domain-move-2 N1):* a suffix that is a public suffix of the list's ICANN section
  (`co.uk`), which no operator owns, is always refused. A private-section entry is refused too,
  unless the configuration says it is the operator's own listing (`origin_suffix_owned`, as for
  the hosted frames domain, `lemhosted.app` since 2026-12-09, ADR-0013 Q4): on a platform's entry (`github.io`) anyone may register a label's
  name. An owned listing is accepted: it puts every label on a site of its own, which is more
  separation, not less. The site check that gates app sharing (ADR-0013 §7.1) takes a label
  host's registrable domain, not the suffix's, so a listing leaves sharing on; and it says
  cross-site only if the dashboard's and the label's registrable domains differ under the whole
  list *and* under its ICANN section alone, so a browser whose list lacks a private-section entry
  can never see same-site what the control plane counts as cross-site. Pinned by
  `internal/cp/config/site_test.go` with real private-section entries.
- **Delivery to the browser.** The values are spliced into the served runtime, as upstream stamps
  `BUILD` [V `label.go:140-143`]. The runtime reads constants, never `location`'s first dot.

**Runtime host rules.**

- Label hosts match the §3 regex exactly; every other Host is not a label.
- `a` hosts serve upstream's start page, worker and runtime files, plus `/__bb/clear`.
- `r` hosts serve `/__bb/term` and hashed assets only, with no worker script.
- A top-level document gets the refusal page.

**Development.**

- The dashboard runs at `https://lem.localhost:<port>`, with suffix `u.lem.localhost`, served with
  a certificate from a local CA (as the harness does with `lem.test`). This is the same-site
  layout; `*.localhost` resolves to loopback in browsers. *Amended (control-core review 2, N6): it
  was `http://`, but the dashboard origin is `cp_origin`, which ADR-0002 §5 (D2) signs into every
  layout and requires to be `https`; the control plane refuses an `http` origin.*

**Harness.**

- Docker with dnsmasq and a local CA, egress blocked.
- **Profile S** (default, as alpha): `app.lem.test` and `*.u.lem.test`.
- **Profile X**: `*.lemuc.test`.
- *Amended 2026-12-06 ([ADR-0013](0013-sharing-apps.md) §14 PR 1):* profile X is the default, as
  `*.lemhost.test`, on every lane; profile S runs on the `samesite` lane (`e2e/README.md`).
- `evil.test` as the foreign site.
- Playwright on Chromium, Firefox and WebKit; iOS by hand.

## 9. Assets, headers and cleanup

### 9.1 Assets (closes defect 7)

**The runtime** carries xterm.js 6.0.0 and its fit, WebGL, search, web-links and unicode-graphemes
addons, vendored verbatim under `internal/control/web/vendor/`, pinned by hash in
`third_party/vendored.sha256` and recorded in `THIRD_PARTY_NOTICES.md` (amended 2026-12-10: the
text said a TS/pnpm bundle of xterm 5.5.0 and addon-fit).

**Not carried from upstream:** eruda, web fonts, the device-served pages (`shellweb`, `fileshare`,
`proxyweb`, `capbar`).

**xterm settings:**

- `linkHandler` opens only `http:`/`https:` URLs, on click, with `noopener,noreferrer`;
- no clipboard addon: OSC 52 is `term.js`'s, a write only, under the rules of **Program copy** (§7);
- `windowOptions` all false, so there are no title reports;
- every paste is the browser's `paste` event, its text without ESC and 8-bit CSI, so no clipboard-read
  is needed. Off a Mac, Ctrl+V pastes (xterm would send `^V`) and Ctrl+C with a selection copies it,
  otherwise `^C`;
- Shift+Enter sends ESC CR, as Alt+Enter does (xterm 6.0.0, as 5.5.0, sends a bare CR, the same as Enter);
- multi-line paste confirmation is LATER.

**CI** fails when any built asset references an external origin.

### 9.2 Headers

Every `frame-ancestors` lists **each** ancestor, because CSP checks the whole chain.

| Response | CSP (essentials) | Other |
|---|---|---|
| `D` | `default-src 'self'; script-src 'self'; connect-src 'self' wss://app.lem.gg; frame-src https://*.u.lem.gg; worker-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`. `style-src 'self'`, adding `'unsafe-inline'` only if the UI kit needs it [A, O-14] | `COOP: same-origin`; `CORP: same-origin`; the `Sec-Fetch-Site` rule (§8.1); `nosniff`; `Permissions-Policy` denying camera, microphone, geolocation, USB, serial, HID and payment. Sign-in is a navigation, not a form post |
| `/__bb/start` on `A` | `script-src 'self'; frame-src 'self'; frame-ancestors <D>` | `Referrer-Policy: same-origin`; `Origin-Agent-Cluster: ?1` |
| App documents (built by the worker) | The app's own CSP minus `frame-ancestors`, plus Lem's `frame-ancestors 'self' <D>` (ancestors: the connection frame and `D`). `X-Frame-Options` removed [V `label-sw.js:774-787`]. The shim is admitted through the app's nonce, else through a hashed inline loader | `Referrer-Policy: same-origin`; `Origin-Agent-Cluster: ?1` |
| `/__bb/term` on `R_t` | `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'` (xterm [A]); `font-src 'self'; frame-src 'none'; worker-src 'none'; frame-ancestors <D>` | `Origin-Agent-Cluster: ?1` |
| `/__bb/clear` on `A` | `script-src 'self'; frame-ancestors <D>` | — |

### 9.3 Worker, assets and caching

**Entry documents and the worker** are build-stamped and served `no-cache`.

**Assets** are hashed and `immutable`.

**App responses** are never cached in the alpha.

### 9.4 Sign-out cleanup

The owner has decided that sign-out clears all app data in that browser profile.

**Bookkeeping.** `D` records `{user_id, core}` in its own `localStorage` (`lem.origins.v1`) for each
app origin it frames. `R_t` stores nothing.

**Revoke the session first.** On "Sign out", before anything else:

1. `D` writes a durable `lem.logout-pending.v1` marker to its `localStorage`.
2. It sends `POST /auth/logout` with `fetch(..., {keepalive: true})`, under ADR-0002's `Origin`
   check. Revocation follows ADR-0002 §10.
3. Only then does it tear down tabs and clear. Clearing does not need the session.

If the tab is closed or crashes at any point after step 2, the session is already revoked. Any
later `D` load, or a `pageshow`, `resume` or `visibilitychange` event in a surviving tab, that finds
the marker does two things:

- it re-sends the logout, which is idempotent;
- it finishes the teardown and clearing below.

The marker is removed when no entries remain pending.

**Then tear down every tab:**

1. Every `D` tab holds a shared Web Lock, `lem-frames`, while it has frames, and takes it before it
   frames an origin.
2. The signing-out tab broadcasts `signout` on `BroadcastChannel('lem-session')`.
3. Every tab then removes all its frames, which closes their PCs and stops app script, and releases
   the lock.
4. The signing-out tab waits up to 3 s for the exclusive lock. It then clears two origins at a
   time, each pair only while no tab holds the lock, holding it exclusively for that pair alone.

**Then clear each recorded origin.**

1. `D` frames `/__bb/clear` hidden.
2. The page acts only on a `clear` message from `window.parent === window.top` with origin `D`.
3. It posts `wipe` to the active worker, which drops its in-memory jar and stops answering.
4. It unregisters the worker, deletes Cache and every IndexedDB database
   (`indexedDB.databases()` [A, B-7]), clears `localStorage` and `sessionStorage`, and expires the
   native cookies that script can see.
5. It replies `cleared`.

Entries that did not clear stay pending, including those behind a tab that did not release in
time, and are finished by the marker rule above. A signed-out page also keeps retrying them while it
is open, skipping a try while any tab holds `lem-frames`, and tells the user that app data is still
in the browser until none is left. An app open that waited for the lock gives up if the user signed
out meanwhile. A clear can fail after every frame is gone. In Playwright's Firefox build, a frame
removed while its `indexedDB.open` was in flight left a connection that blocked deleting that
database until its tab was closed (a reload did not free it). The clear page's `deleteDatabase`
cannot release it. A same-origin `POST` answered with `Clear-Site-Data: "storage"` did, in that
build: `indexedDB.databases()` then came back empty (a fresh open was not tested). That is not
adopted (implementation notes E1); if it is, only `"storage"`, never `"cookies"` or `"*"`, because
`D` and the app origins share one site. App data can also come back after clearing, through an
app's `about:blank` popup (§7).

*Amended by [ADR-0014](0014-resources-in-their-own-tab.md) (accepted 2026-12-07):* an app opened
in its own tab keeps data in a partition `D` cannot frame; the tab clears it when it learns of the
sign-out, open or at its next load (ADR-0014 §8).

**A different user.** If `D` loads for a different user, entries recorded for any other `user_id`
are cleared before the inventory renders.

**Deletion cleanup is deferred.** IDs are never reused, stale storage is inert, and sign-out clears
it.

## 10. Supported-app matrix (alpha)

| App behaviour | Alpha |
|---|---|
| Registers its own worker | Refused |
| Sets CSP or `X-Frame-Options` | CSP kept except `frame-ancestors`; XFO replaced (§9.2). Nonce, `strict-dynamic` and hash-only cases in B-12 |
| Needs `crossOriginIsolated` (COOP+COEP) | Unsupported. The worker detects it and `D` explains |
| Redirects to its own literal upstream address | Rewritten to a path |
| Redirects elsewhere | Shown as a "new tab" page (§6.4) |
| Builds absolute URLs from `Host` | Breaks (the engine sends the literal upstream as `Host`) |
| Cookies | Kept in the jar; HttpOnly hidden from `document.cookie`. Lost on Firefox navigations when the app suppresses same-origin referrers (§6.2) |
| WebSocket, SSE, uploads, large downloads | Supported. Subprotocols come with the ADR-0004 amendment. Measured on upstream (Chromium only): SSE beyond 60 s, 100 MB each way [M] |
| OAuth/OIDC callbacks to the app, frame-busting, `window.opener` to its own origin | Unsupported |
| Camera, microphone, geolocation, WebAuthn, payment | Denied. Only `clipboard-write` and `fullscreen` are granted |
| Windows without service workers | Apps show an error; terminals work |
| Safari and iOS | Same-site embedded frames under `D` [A, B-4, B-6]. A backgrounded tab ends the PC within the lease (ADR-0002 Q2) |

## 11. Required tests

### 11.1 Hostile app and controls

A hostile test app runs on both engine containers. Each row **fails when its control is removed**.
Where a listener has two checks, each is disabled in turn by a hook, and the case built to pass only
the other check must fail.

| ID | Attack, with expected result | Control removed to show failure |
|---|---|---|
| O-01 | Label vectors, with pairs that differ in exactly one input, and str16 reject cases → every label distinct and matching | Drop any input: a pair collides |
| O-02 | `D` (through a hook) sends `init` for another resource → the frame does nothing | The frame's `core` recomputation |
| O-03 | App A1 plants canaries in its jar, Cache, IndexedDB and `localStorage`; A2 (same machine), A3 (other machine), `R_t` and `D` probe for them → none visible. A1 reads `top.document` → SecurityError | Drop `resource_id` from the derivation: A1 = A2 |
| O-04 | Every F→D type posted to `D`: from app content; from a popup that content opened; from a hooked frame navigated to `evil.test` (right source, wrong origin); from an extra frame on A1's origin (right origin, wrong source) → no state change and no `POST /v1/connections` | `D`'s origin check; `D`'s source check |
| O-05 | A popup on `evil.test` holding `opener` posts `ws_open` to the connection frame (wrong source, wrong origin). A hook gives the right source with the wrong origin → ignored | The connection frame's source and origin checks (the defect-5 fix) |
| O-06 | Schema: an unknown key, an own `__proto__`, extra `ports`, an SDP over the cap, a never-ending ICE stream → dropped; memory stays bounded | Schema and size checks |
| O-07 | App script sends `ws_open` and HTTP with `type:"terminal"`, a path of `/__bitbang/shell`, and a `resource` naming another app → the host's SYN log shows only `{http\|websocket, own app_…}` (the host-admission layer is tested alone in ADR-0004 T1/T2 and ADR-0002 N-18) | Frame-built SYNs |
| O-08 | **Profile S.** With A1 open in another tab, `evil.test` and A2 (through `allow-popups-to-escape-sandbox`) open an A1 URL top-level → the refusal page; A1's upstream records no request | The §6.1 rule (send `document` navigations to the worker) |
| O-09 | With A1 open and connected in another tab, A2 frames A1 URLs with `referrerpolicy=no-referrer` (GET) and submits a POST into an A1 frame → the upstream sees the GET with no cookies and no `Origin`, and no POST | Cookieless unattributed requests; the attribution check |
| O-10 | A2 frames A1's `/__bb/start`, an app path and `/__bb/clear`, and frames `R_t`'s `/__bb/term` → nothing renders; A1's canaries survive. In profile S, A1's `/__bb/clear` opened top-level → inert, canaries survive | `frame-ancestors` lists; `clear`'s parent/top/origin check |
| O-11 | App content navigates its frame to `evil.test`, redirects there via `Location`, and is navigated by an external popup holding `opener` → the frame stays on A1; the redirect shows the "new tab" page | `frame-src 'self'`; the worker's external-`Location` page |
| O-12 | App registers `/evil-sw.js`, `/__bitbang__/connection.js` (scope `/__bitbang__/`), `/__bitbang__/label-sw.js?x` and `label-sw.js` at scope `/x/`, and plants runtime files in Cache → after reload, only Lem's worker at `/`, with the build stamp from the network | Each separately: the `Service-Worker: script` refusal; the query refusal; the scope check; never-from-cache |
| O-13 | Hostile terminal output: OSC 8 links to `javascript:` and `data:`, OSC 52, `CSI 21 t`; the user clicks the link → no script, no navigation, clipboard unchanged (the machine not allowed for program copy, §7), no title echoed into the shell. An `https:` link opens with `noopener` | `linkHandler` scheme filter; `windowOptions` |
| O-14 | Egress blocked, CSP reports collected, the full alpha flow → zero violations and zero external requests. A hook-injected inline script in `D` does not run | Vendoring; `D`'s CSP |
| O-15 | Tabs T1 and T2 both show A1; T2 keeps writing to its jar and IndexedDB in a loop; sign out in T1 → T2's frames are gone first; within 5 s A1 has no jar, Cache, IndexedDB, `localStorage` or worker; T2's PC is closed | Cross-tab teardown (BroadcastChannel and lock); `clear` |
| O-15b | The tab is closed 100 ms after "Sign out" → the session is revoked server-side (the old cookie gets 401 on `D`'s API). The next `D` load finds the marker and finishes clearing | Logout sent first, with `keepalive`; the pending marker |
| O-16 | U1 plants canaries and closes the browser without signing out; U2 signs in on the same profile → U1's origins are cleared before U2's inventory renders | Cleanup on a change of user |
| O-17 | Through a hook, a CP-relayed close arrives for a `cid` ten times in a minute → at most 3 reconnects per 5 minutes; a `state:closed` from the frame alone → none | `D`'s reconnect cap; no frame-caused reconnects |
| O-18 | A 10-minute SSE stream and a 2 GB download, on Firefox and Chromium → complete | Keepalive (§6.3) |
| O-19 | Two tabs on A1; close one in the middle of a download → only in-flight requests fail; the next request succeeds | `pickConnection` fallback |
| O-20 | 700 KB of `Domain=lem.gg` cookies planted by app script → `D`, `R_t` and A1 still load. Startup with a suffix that is a public suffix, or with a dashboard host matching the regex → refused. Host `r<core>.u.lem.test.evil.test` → not a label | 1 MB header acceptance; startup checks; exact regex |
| O-21 | A1 frames its own HTML served with `Content-Security-Policy: sandbox allow-scripts allow-forms`; that document sets `<meta name=referrer content=unsafe-url>` and submits a POST to A1 → the POST never reaches A1 (unattributed, so refused), on every engine | Attribution never by a sandboxed document's referrer, nor past a foreign `clientId` |

### 11.2 Browser tests

These run in Playwright on Chromium, Firefox and WebKit, in profile S and in profile X. A manual
pass on iOS Safari and on one other iOS browser covers B-4, B-6 and B-8. ADR-0002's B-1 to B-3 also
apply.

- **B-4:** worker registration and control in `A` under `D`.
- **B-6:** the jar and IndexedDB persist across a reload and a restart; ITP by hand.
- **B-7:** `indexedDB.databases()` exists, and `clear` empties the partition.
- **B-8:** service-worker availability in private and strict modes, Brave included.
- **B-9:** `generateCertificate` and DTLS in a sandboxed frame, relay-only included.
- **B-10:** each engine sends `Service-Worker: script`.
- **B-11:** `Sec-Fetch-Site` and `Origin` on requests from apps to `D`.
- **B-12:** compatibility apps: strict CSP variants, XFO DENY, COOP+COEP, Vite dev-server HMR, an
  app that checks `Origin`, absolute redirects, cookie login, and a no-referrer app on Firefox.

## 12. LATER

**Runtime/content split for apps.** A Lem-only `r<core>` runtime origin per app would hold the PC.
The app would keep `a<core>`, reached only through a MessagePort carrying its own resource's HTTP
and WebSocket traffic.

- **What it buys:**
  - app script loses DTLS-level access to the connection;
  - the ≤ 300 s relay tail after the tab closes ends;
  - together with certificate pinning on Chromium and Firefox (WebKit refuses
    [D `device-origins.md:304-316`]), it closes ADR-0002 §12's relay residual.

  App script could still proxy its own resource while the tab is open.
- **What must be measured first:**
  - the cross-origin worker path (worker → same-origin bridge → port → `R`), including
    `frame-ancestors` listing `D` on the bridge;
  - multi-tab routing of requests to the right tab;
  - keepalive across the extra hop;
  - third-party partitioned workers on each engine.
- **Why adding it later loses no app state.**
  - The storage key is (origin `a<core>`, top-level site, cross-site-ancestor bit). That key is the
    same for `D > A > A` and for `D > R > A`.
  - `r<core>` is stateless.
  - The change is code only, delivered by the build-stamped worker update.
  - **This holds only if** the split keeps the same `origin_suffix` and the suffix's PSL status
    does not change.

**Other LATER items:**

- an isolated top-level tab for COOP/COEP, OAuth or frame-busting apps (ADR-0014, accepted, opens
  resources in their own tab but keeps the app framed, so this item stays LATER);
- PSL listing of the suffix (after the alpha, by owner decision). In the same-site layout, listing
  makes every app cross-site to `D`. That flips the cross-site-ancestor bit and **resets every app's
  stored data**;
- per-app permissions;
- tagging requests by tab;
- navigation tokens for no-referrer apps;
- address-bar mirroring;
- caching in the worker;
- deletion cleanup;
- multi-line paste confirmation;
- a CDN for the runtime host.

## 13. Alternatives rejected

| Alternative | Why rejected |
|---|---|
| An origin per device, or per device plus target (upstream) | Apps and terminals on one machine would share storage; the target came from a guess a frame could poison |
| The split in the alpha (revision 1) | Its cost (B1, the bridge, multi-tab routing, an unmeasured path) is out of proportion to what it closes in an owner-only alpha (§12) |
| Terminals on `D` | §4 |
| A per-browser HMAC secret in labels | Protects nothing Lem relies on (§3); eviction resets every app; no fixed vectors |
| Nested labels | A certificate per machine |
| Stripping the app's CSP | Removes the app's own XSS defences |

## 14. Cross-ADR changes made on this branch

Each is a separate commit that changes nothing else.

- **ADR-0004 §6.3.**
  - The `websocket` SYN carries `headers`: the jar's `cookie`, `origin` and
    `sec-websocket-protocol`. The reply returns the selected subprotocol.
  - The engine sends the route's literal upstream address as `Host` [V `http.go:500`].
- **ADR-0002.**
  - A connection permit names exactly one resource. §2.4, §8.1 and N-17 are updated.
  - The reconnect limit is 3 per resource per 5 minutes (N-30, §12).
  - Errata lines on the last bullet of §9 and on §12: certificate pinning is LATER in ADR-0003, so
    the v1 residual stands as written, on every engine.

## 15. Owner questions

All the earlier questions are decided:

- sign-out clears app data;
- the same-site layout is the self-host minimum;
- apps get only clipboard and fullscreen;
- the supported-app matrix is published;
- the CP binary serves the resource origins;
- PSL listing is deferred.

One remains:

1. **The second registrable domain for app content.**
   *Recommend:* decide after B-4, B-6 and B-8 in profile X (§8.2), and before public sign-up,
   because moving the suffix resets every app's jar. Until then, run on `*.u.lem.gg`.
   *Answered 2026-12-04 (ADR-0010 §14 item 3):* `lemhost.app`; the move follows B-4, B-6 and B-8
   and precedes app sharing.
   *Amended 2026-12-09:* the frames moved there on 2026-12-07 and on to `lemhosted.app` on
   2026-12-09; `lemhost.app` is retired and kept registered (§8.2).

---

## Appendix A. Response to review 1

| Finding | Disposition |
|---|---|
| B1 (bridge `frame-ancestors`) | Gone with the split. Every remaining `frame-ancestors` lists each ancestor (§9.2) and is tested by O-10 |
| B2 (top-level navigation) | Stated as §6.1, added to §8.1, tested by O-08 in profile S. The §3 secrecy claim now names its controls |
| B3 (second tab at sign-out) | Cross-tab teardown before clearing (§9.4); O-15 runs with two tabs |
| S1 (keepalive) | Carried (§6.3); O-18 |
| S2 (multi-tab routing) | Behaviour stated (§4); O-19; tagging is LATER |
| S3 (`frame-src` versus `Location`) | `frame-src 'self'` is the rule; external `Location` becomes a "new tab" page (§6.4); O-11 |
| S4 (no-referrer on Firefox) | Listed limitation (§6.2, §10); B-12 |
| S5 (relay overclaim) | §7 states ADR-0002's residual as is; §12 claims only what the split buys |
| S6 (evidence base) | [M] is qualified as Chromium only, same-site. The second domain waits on B-4, B-6 and B-8 (§8.2) |
| S7 (cookie flooding) | §8.1 table; O-20 |
| S8 (tests) | O-08, O-09 and O-10 rewritten with their preconditions; links made testable (`R_t` gets popups, O-13); controls that had no test now have one (O-05, O-06, O-11, O-17 to O-20) |
| S9, I-1 to I-6 | ADR-0004 and ADR-0002 errata (§14). I-6 is moot, since deletion cleanup is deferred |
| NITs | Citations corrected (§1). `ACAO *` is no longer called a weakness. `D`'s style and sign-in notes (§9.2). The xterm `linkHandler` and `windowOptions` (§9.1). OAC on app documents. `allow-modals` and fullscreen listed as spoofing (§7). `Sec-Fetch-Site` excludes document routes. Worker-script query refused. Desktop-only process separation (§7) |

**One partial disagreement.** The review suggests that `R` also check `location.ancestorOrigins`. It
is not added. A frame acts only on an `init` from `window.parent` with origin `D`, and is inert at
top level (§5). `ancestorOrigins` is absent in Firefox and would add nothing those checks lack.

## Appendix B. Implementation notes and browser-test tasks (from review 2)

These bind the implementation. They are not merge holds for this ADR.

**Worker:**

- **Reserved paths.** The worker reserves `/__bb/*` and `/__bitbang__/*`. They are answered from the
  network and never proxied upstream.
  - Without that, `D`'s framed `/__bb/clear` would be an unattributed GET answered by the app, which
    could reply `cleared` without clearing.
  - Apps that use those paths are shadowed.
  - Add the reservation to O-10.
- **Session-cookie sweep.** It runs only after a valid `init`, never on the navigation fetch to
  `/__bb/start` [V `label-sw.js:557-562`]. Otherwise one app can navigate a frame to another app's
  start page and drop that app's session cookies.

**Frames:**

- **`ws-shim.js`** adds `event.origin === location.origin` to its listener, which checks the source
  only [V `ws-shim.js:62`].
- **WebSocket `origin`.** The connection frame sets the WebSocket SYN's `origin` itself, to the
  app's own origin (the app frame's `location.origin`). It never takes a value from the shim.
  Cookies come from the worker's jar. The engine applies §6.2's `Origin` rule: it rewrites an exact
  match to the upstream's own origin, and refuses an upgrade whose `origin` is present and
  different.
  - *Amended by the architect's ruling on ADR-0004 review 1.* This bullet used to say "the literal
    upstream authority", which the engine now refuses.
- **`init` check.** It compares the **full host**, `prefix(kind) ‖ core`, and checks that `kind`
  agrees with the prefix of `resource_id`.
- **Terminal paste.** xterm strips ESC from pasted text in bracketed-paste mode (test with the
  pinned xterm version).

**Dashboard:**

- **Cookie recovery.** The cookie-recovery endpoint (§8.1) is a confirm page. Its button POSTs
  under the `Origin` check, and only that POST returns `Clear-Site-Data: "cookies"`. Otherwise a
  cross-site navigation would be a logout CSRF.
- **Sign-out marker.** `D` acts on the sign-out marker at `pageshow`, `resume` and
  `visibilitychange`, as well as at load (§9.4).

**ADR-0004:**

- **Header tests.** Add a T-row for forwarding WebSocket headers (`cookie`, `origin`,
  `sec-websocket-protocol`, and the returned subprotocol) when the code lands.
- **`X-Forwarded-Host`.** The fork's header [V `http.go:501`] is deleted, per T21.

**Browser-test tasks:**

- B-4, B-6, B-7, B-8 and B-12 (§11.2);
- whether Chrome freezes background tabs that hold Web Locks or an RTCPeerConnection, and so stalls
  the sign-out teardown;
- iOS tab suspension during sign-out: the logout must already have been sent, and the marker must
  finish the cleanup on resume.
