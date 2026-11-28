# ADR-0003: Browser origins, domains and runtime isolation

- **Status:** Proposed, revision 1
- **Date:** 2026-11-27
- **Deciders:** project owner, architect thread
- **Depends on and is consistent with:**
  - [`PLAN.md`](../reorientation/PLAN.md): one data plane (the fork's), owner-only alpha, YAGNI;
  - ADR-0001: fork of BitBang; this ADR closes defect 5, narrows defect 6 and closes defect 7;
  - ADR-0002 (merged, revision 2): the dashboard page holds the session and requests permits; the
    runtime frame owns the RTCPeerConnection and the certificate that the permit's `cnf` binds;
  - ADR-0004: resource IDs, owner-only admission on every SYN, fixed app upstreams, the
    `unknown`-resource contract (§8, T37).

Evidence marks:

- **[V path:line]**: read in source at the pinned SHA. Pins: bitbang-server `dbad2a7` (paths under
  `bitbang-server/`), bitbang-cli `4d1610a`, bitbang docs `f259206`.
- **[M x]**: measured in the P1-A spike (`spike/p1a/REPORT.md`, claim x), upstream unmodified.
- **[D]**: stated in upstream design docs, not checked by Lem.
- **[A]**: assumed. Every [A] that matters names a browser test (§11.2).

Scope tags: **ALPHA** is built for the alpha slice (owner-only; a terminal on each of two machines;
one published app per machine). **LATER** is sketched only.

---

## 1. Context

**What the fork's browser runtime does.**

- **Labels.** The label is `base32(HMAC(secret, uid/target/code))[:16]`. The secret lives in the top
  page's `localStorage` [V `web/bootstrap.js:650-661`, `:637-648`]. `target` is guessed from the
  path's first segment unless a device once reported `routing: direct` [V `:675-680`]. A frame
  message writes that report [V `:961-976`, `web/connection.js:3944`].
- **Topology.** Three frames: the top page; a connection frame on the label origin, which holds the
  signaling socket, the RTCPeerConnection and the service worker; and a content frame **on the same
  origin** [V `connection.js:1-25`, `:439-442`, `:3162`, `:3199`; `bitbang/device-origins.md:11-37` D].
- **Parent host by first dot.** Every component derives the parent host by cutting the first DNS
  label, with no configuration [V `connection.js:37-40`, `web/label-sw.js:49`,
  `internal/handler/label.go:48-61`].
- **Message checks.**
  - The top page and the connection frame check both source and origin [V `bootstrap.js:735-737`,
    `connection.js:50-55`].
  - The connection frame's content-frame listener checks **source only** [V `connection.js:3980-3981`,
    `:2195`].
  - The service worker takes `config` (debug, which loads eruda from a CDN, and cookie jar off) from
    any client [V `label-sw.js:154-176`, `:1083-1085`].
- **What app script can reach.** Device pages get `__bitbang.pc`, the raw RTCPeerConnection
  [V `connection.js:4207-4215`]. A magic WebSocket path `/__bitbang/<type>?…` lets a page open a
  stream of **any** type with page-chosen fields [V `connection.js:1781-1822`]. Device pages post to
  `'*'` [V bitbang-cli `internal/capbar/capbar.go:132`, `internal/proxyweb/proxy.html:92`].
- **What is already right.**
  - A label host serves only runtime files and never device content, so device script cannot
    register a worker of its own [V `label.go:63-75`, `:121-150`; M f].
  - The worker answers only navigations it can attribute to its own origin [V `label-sw.js:574-629`].
  - It replaces the app's framing headers and keeps the rest of the app's CSP [V `label-sw.js:774-787`].
  - Labels are routed before any other server route [V `cmd/signaling/main.go:222-233`].
- **Weaknesses that stay in the fork as is.**
  - It adds `Access-Control-Allow-Origin: *` to every device response [V `label-sw.js:1139-1141`].
  - The terminal page comes **from the device** and loads xterm.js from jsDelivr with no SRI
    [V bitbang-cli `internal/shellweb/static/index.html:6,36-37`, `shell.js:56-61`].
  - WebSocket SYNs carry cookies but drop subprotocols [V `connection.js:1787-1793`,
    bitbang-cli `internal/streamtype/websocket.go:99,178`].

**What the spike measured [M].**

- Distinct label origins partition cookies, Cache and IndexedDB.
- App script cannot read the top page and cannot install a service worker.
- App script **can** reach the RTCPeerConnection and its same-origin connection frame (claim f).
- The source-only listener and the routing poison are confirmed in source. Merging two apps' cookies
  was **not** reproduced at runtime (claim e).
- A self-hosted stack needed:
  - wildcard DNS;
  - one certificate covering `lem.test` and `*.lem.test`;
  - a front end that passes `Host` and blanks `Cookie`;
  - no code changes. The first-dot rule happened to fit that layout.

**Lessons from Lem's own same-origin service worker** [V per `lem-dataplane.md` §3]:

- **Keep:** its cookie-jar parser (prefixes, expiry checked on read), header filtering, `Location`
  rewriting and per-layer unit tests.
- **Drop:**
  - the synchronous `parent.__lemWsBridge`, which only worked because the app frame was same-origin
    with the dashboard;
  - stripping the app's CSP wholesale;
  - the single `activeDeviceId`.

**Requirements:** brief §6.4 and its risk register, §8 ("malicious upstream app", "compromised
bootstrap delivery"), and §10.1 ("Browser security", "HTTP/WS").

## 2. Decision

1. **One origin per resource, never per device.** Every resource gets a **runtime origin** `R`, which
   runs only Lem code. An app also gets a **content origin** `A`, where the app's own documents run.
   The label is a hash of `(cp_origin, user_id, machine_id, resource_id)` (§3). Labels are stable,
   need no secret and never collide.
2. **The PeerConnection never shares an origin with app content.** This is the decision that narrows
   defect 6.
   - `R` holds the RTCCertificate, the RTCPeerConnection and the SWSP session, as ADR-0002 requires
     of the runtime frame.
   - `A` reaches `R` only through a MessagePort. On that port `R` accepts HTTP and WebSocket requests
     for **its own** resource, and nothing else.
   - App script can therefore do nothing over Lem that `fetch()` would not already let it do.
3. **Terminals render in their own runtime origin**, with vendored xterm.js. They never render on
   the dashboard origin. Terminal origins have no service worker and no storage.
4. **Message discipline.**
   - Every window listener checks exact source **and** exact origin. Each expected value is computed
     by the receiver from its own configuration.
   - Every message type is on a per-boundary allowlist with field schemas and size limits.
   - No message changes a label, opens a URL or causes a permit request.
   - The BitBang vocabulary (`routing`, `open`, `bb-*`, `location`, `title`, `pin`, `prove`) is
     deleted.
5. **Domains.**
   - The dashboard is the CP origin (`cp_origin`).
   - Runtime and content origins are one DNS label under a configured `origin_suffix`, covered by one
     single-level wildcard certificate (DNS-01).
   - **Lem Cloud** puts the suffix on a separate registrable domain. **Self-hosters** may use the
     same registrable domain, with weaker properties that are stated in §7.
   - Nothing is derived "from the first dot".
6. **Assets.** No third-party script anywhere. xterm.js is bundled. Strict CSP is set per origin
   role. The service worker is build-stamped and never served from a cache.
   - **Sign-out** clears every content origin used in this browser profile.
   - **Deleting a resource** clears its content origin.
7. **Compatibility.** The app's own service worker is refused. The app's CSP is kept, except for
   framing. COOP/COEP-dependent apps and OAuth callbacks are unsupported in the alpha and get an
   actionable error. The isolated top-level tab is LATER.

## 3. Origins and labels

### 3.1 Derivation (ALPHA)

```
core   = base32lower( SHA-256( D("lem-origin-v1") ‖ str16(cp_origin) ‖ str16(user_id)
                               ‖ str16(machine_id) ‖ str16(resource_id) ) )[0:20]
R host = "r" ‖ core ‖ "." ‖ origin_suffix            every resource
A host = "a" ‖ core ‖ "." ‖ origin_suffix            app resources only
origin = scheme_of(cp_origin) "://" host [":" origin_port]
```

**Encoding:**

- `D()` and `str16()` are ADR-0002 §5 exactly. `base32lower` is RFC 4648 lowercase, unpadded;
  taking 20 characters keeps 100 bits.
- `user_id` is the **viewing** user (ADR-0002 `sub`), `machine_id` is assigned by the CP, and
  `resource_id` is the ADR-0004 ID (`trm_…`/`app_…`).
- Vectors live in `protocol/origin-v1-vectors.json`, consumed by the TS tests (and by Go if the CP
  ever needs labels).
- The runtime host matches label hosts with exactly `^[ar][a-z2-7]{20}\.<origin_suffix>$`, after
  lowercasing and stripping the port. Every other Host is not a label.

**Properties:**

| Requirement | How it holds |
|---|---|
| Stable per user and resource (the cookie jar persists) | All inputs are immutable IDs. The same origin every visit and every tab in a profile. Machine replacement keeps `machine_id` (ADR-0002 §11), so labels survive it. A deleted and re-created app gets a new ID, and so fresh storage |
| Two resources never collide | `resource_id` is an input. `machine_id` is too, so a rogue machine that copies another machine's agent-generated resource ID still gets another label. Finding a 100-bit second preimage by grinding IDs is infeasible |
| Two users on one profile never collide | `user_id` is an input. It is the viewer, so LATER sharing gives each viewer its own jar for the same resource |
| Two control planes never collide | `cp_origin` is an input |
| Runtime and content never collide | The `r`/`a` prefix |
| Unguessable | **Not required.** No control depends on secrecy. BitBang leaned partly on label secrecy against navigation CSRF (`label-sw.js:613-618`). Lem replaces that with attribution plus cookieless unattributed requests (§5.4), storage partitioning, and `frame-ancestors` |

**Verified pairing.**

- `R` recomputes `core` from the `init` message (§5.2) and refuses to run unless the result equals
  its own hostname. A bug in the dashboard therefore cannot carry resource Y through `R_X`.
- `R` and `A` derive each other's origin by swapping the prefix, so neither ever trusts a message
  for it.

**Privacy (accepted).**

- Labels are not secret, but they are opaque. Anyone holding the three IDs can compute one.
- DNS resolvers and the TLS front end see a stable name per user and resource.
- Certificate Transparency sees only the wildcard.

### 3.2 What each origin holds

| Origin | Holds | Never holds |
|---|---|---|
| `D`, the dashboard (= `cp_origin`) | The session cookie (HttpOnly; set by the CP). The signaling WSS. In memory, per connection: permit, host key, `cid`, the expected `fp_B` (ADR-0002 §3). Its own list of content labels opened in this profile, used for cleanup (§8.4) | An RTCPeerConnection or RTCCertificate. Any byte from a host other than SDP. Any terminal stream, app response, host-supplied HTML or script. A service worker |
| `R`, the runtime (one per resource) | A fresh RTCCertificate per connection (non-extractable, **never persisted**: ADR-0002 App. B). The RTCPeerConnection and SWSP session. For terminals: xterm.js and the terminal stream. For apps: the port endpoint | The session, permit or host key. Host-supplied HTML or script. A service worker. Any persistent storage |
| `A`, the app content (one per app) | The app's documents. Lem's service worker, shim and bridge. The cookie jar. The app's own storage | Any Lem credential. The PC, certificate or SWSP. Anything about another resource |

Lem code in `A` (worker, shim, bridge) is **no stronger than the app**: app script shares its realm
and storage. `A` is therefore treated as app-controlled throughout.

### 3.3 Terminals: in an isolated origin, not on the dashboard

- **What a terminal frame can do.** A terminal frame holds a control attachment. That is owner
  authority on that machine (ADR-0004 §6.4).
- **Its input is hostile by routine.** The stream it parses carries bytes from any program, file or
  remote host that the shell touches.
- **On `D`,** a parser or link-handler bug in that path would escalate from "one shell's output" to
  the origin that mints permits for every machine and holds the session.
- **In `R`,** the same bug reaches one terminal's connection. That connection is already
  influenced by the same bytes.
- **Uniform with ADR-0002.** Putting terminals in `R` also keeps `D` free of PeerConnections, as
  ADR-0002 §3 requires.
- **Cost.** One frame and one PC per open terminal, about 1.1 s to connect directly and 2.6 s over
  relay [M].

**Per terminal, not per machine.** Same-origin sibling frames can script each other, so a shared
terminal origin would let one terminal's bug type into every other terminal.

**No device-served UI.** The terminal page is Lem's runtime asset, never device-served (ADR-0004
builds no in-process HTTP handler).

## 4. Frame and worker topology

```
tab: https://app.lem.example/…                         D  session, signaling WSS, permits
├─ iframe R_t  https://r<t>.<sfx>/__lem/rt             R  terminal: cert, PC, xterm
└─ iframe R_a  https://r<a>.<sfx>/__lem/rt             R  app: cert, PC, port endpoint
   ├─ iframe (hidden) https://a<a>.<sfx>/__lem/bridge  A  registers the worker; holds the port to R
   └─ iframe content  https://a<a>.<sfx>/<path>        A  app documents, controlled by sw(a<a>)

app fetch ─▶ sw(a<a>) ─clients.matchAll─▶ bridge ─long-lived port─▶ R_a ─SWSP {http, app_a}─▶ host
app WebSocket ─▶ shim ─▶ sw (attaches the jar's cookies) ─▶ same path ─▶ SWSP {websocket, app_a}
```

**Sandbox and `allow`** (set by the parent; nested frames inherit restrictions):

| Frame | Sandbox | `allow` |
|---|---|---|
| `R_t` | `allow-scripts allow-same-origin` | `clipboard-write` |
| `R_a`, and the content frame | `allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals` | `clipboard-write; fullscreen` |
| Bridge | `allow-scripts allow-same-origin` | — |

- There is never `allow-top-navigation*`.
- `allow-same-origin` is kept so that each frame has a real origin. With an opaque origin,
  `event.origin` would be `"null"` and the origin checks would be meaningless.
- BitBang's camera, microphone and clipboard-read delegation [V `bootstrap.js:592`] is dropped.

**Why a bridge.** The worker needs a path to `R` before the content frame's first navigation exists,
and after the browser restarts an idle worker. It asks a same-origin client per request, as
`pickConnection` does today [V `label-sw.js:674-690`]. That client used to be the connection frame.
Since the connection frame is now cross-origin, the bridge stands in for it. This is the pattern of
BitBang's own device-origins spike, where the top page holds the channel and a start page hands the
worker a port [V `spikes/device-origins/loader.html`; results D].

**Start-up for an app:**

1. `D` creates `R_a`.
2. `R_a` creates the bridge.
3. The bridge registers `/__lem/sw.js` (scope `/`, `updateViaCache:'none'`) and waits for control.
4. The bridge checks the worker's build stamp and posts `bridge.ready`.
5. `R_a` transfers the port.
6. `R_a` creates the content frame at `/`. Address-bar mirroring of the app path is LATER.

## 5. Message protocol

### 5.1 Rules for every boundary

- **Shape.** A message is a plain object `{v:1, t:<type>, …}`.
  - The per-type field schema is exhaustive: an unknown field or a wrong type **drops** the message,
    and an unknown `t` is ignored.
  - Size limits are checked before acting.
  - There is one shared TS validator module, unit-tested against forged cases.
- **Window messages** are accepted only if `event.source` is the single expected WindowProxy **and**
  `event.origin` is the single expected origin string.
  - Both expected values come from the receiver's own deploy configuration (§7.3) and §3.1.
  - They never come from the message, from `location` by first dot, or from storage.
- **Sending.** Every send names the exact `targetOrigin`; `'*'` is never used.
- **Ports are capabilities.** Whatever arrives on a port that `A` can reach is treated as app input.
- **Permits.** No message from any frame causes a permit request. ADR-0002 N-30: permits come from
  the top page's own decisions.

### 5.2 `D` ↔ `R` (window messages)

| Dir | `t` | Fields | Accepted when |
|---|---|---|---|
| D→R | `init` | `kind` (`terminal`\|`app`), `user_id`, `machine_id`, `resource_id`, `upstream` (app: `{port, family}` from ADR-0004 inventory) | Once. `R` recomputes `core` (§3.1) and dies on a mismatch |
| D→R | `prepare` | — | `R` makes a new certificate and a throwaway offer (ADR-0002 §9) |
| D→R | `offer` | `cid`, `sdp` (≤ 64 KiB), `ice_servers` (≤ 8), `transport` (`auto`\|`relay`) | After `prepare`. `D` has already verified `HP`. With `relay`, `R` also sets `iceTransportPolicy:'relay'` |
| D→R | `ice` | `cid`, `candidate` (≤ 2 KiB; ≤ 100 per `cid`) | `cid` is current |
| D→R | `close` | `cid`, `reason` (enum) | Any time |
| R→D | `ready` | `build` | Once per frame load. A `build` that differs from `D`'s reloads the frame once |
| R→D | `fp` | `fp_B` (ADR-0002 §5 grammar) | Only while `D` is awaiting it, after **its own** decision to connect |
| R→D | `answer` | `cid`, `sdp` (≤ 64 KiB) | `cid` is pending. `D` checks that the answer's fingerprint equals `fp_B` (ADR-0002 §9) |
| R→D | `ice` | `cid`, `candidate` | As above |
| R→D | `state` | `cid`, `s` (`open`\|`closed`\|`failed`), `code` (enum) | Display only. It **never** triggers a reconnect |

**Checks.** `R` accepts only `event.source === window.parent` with `event.origin === DASHBOARD_ORIGIN`.
`D` accepts only `event.source === frame.contentWindow` with `event.origin` equal to that frame's
computed `R` origin.

**Reconnect triggers**, under ADR-0002 N-30's rate limit (provisionally 3 per resource per 5 min):

- a click on `D`'s own button;
- a CP-relayed host close for that `cid` on the signaling WSS.

**What `D` never shows.** `D` draws the resource chrome (machine, resource label, direct or relay
path) outside the frame. It never shows a string supplied by a frame, so there is no title or icon
mirroring.

### 5.3 `R` ↔ `A`

| Channel | Message | Rule |
|---|---|---|
| bridge → `R` (window) | `bridge.ready {build}` | `R` accepts only from `bridge.contentWindow` with origin `A` |
| `R` → bridge (window) | `port` + [MessagePort] | The bridge accepts only from `window.parent` with origin `R` (its own host with `a`→`r`) |
| worker → bridge → `R` (ports) | `open {id, kind: http\|ws, method?, path, query, headers:[[n,v]], protocols?}` + [stream port] | Then on the stream port: `body`, `end`, `cancel`, `ws_send {data, text}`, `ws_close {code, reason}`. `R` replies with `head {status, headers}`, `body`, `end`, `error {code}`, `ws_open {protocol}`, `ws_msg`, `ws_closed` |
| shim → worker | `ws_open` + [port] | The worker attaches the jar's cookies and forwards to the bridge |

**Limits**, taken from the tunnel v3 contract:

- path plus query ≤ 8 KiB; headers ≤ 256 KiB;
- ≤ 128 HTTP streams and ≤ 64 WebSockets in flight;
- a WebSocket message ≤ 8 MiB;
- method and header names match the RFC 9110 token grammar;
- body flow uses the SWSP v4 credit the fork already implements [V `label-sw.js:1159-1249`].

**Nothing else crosses.**

- `R` has **no** window listener for the content frame. That deletes the defect-5 listener
  [V `connection.js:3980-4004`] rather than patching it.
- The worker has no security-relevant configuration: debug, eruda and the jar-off switch are gone.

### 5.4 SYN construction and request attribution in `R` and the worker

**SYNs.** `R` builds every SYN from its own state. Fields from `A` fill only `method`, `pathname` and
filtered headers:

- `http`: `{type:"http", resource:<own id>, method, pathname, headers}`.
- `websocket`: `{type:"websocket", resource:<own id>, pathname, headers}`. The headers include
  `cookie` and `sec-websocket-protocol`; see open issue I-1.
- `terminal`: `{type:"terminal", resource:<own id>, mode:"control", cols, rows}`, as ADR-0004 §6.3.

`type` and `resource` are not fields in the `A` schema. The host's per-SYN admission (ADR-0004
§6.3) is the independent second layer.

**Request attribution in the worker.** The worker keeps `attributable()` [V `label-sw.js:619-629`].
A navigation is attributed when either holds:

- its `clientId` is a client of this worker;
- its referrer origin is `A` or the paired `R`.

The difference from BitBang is in what follows:

- **An unattributed request** is sent with **no cookies** and `Origin: null`, and is GET only. Lem
  never relies on the label being hard to guess.
- **An attributed** non-GET or WebSocket request carries `Origin: http://<upstream authority>`.
  The browser never exposes the real `Origin` to a worker [A, B-12], and apps with their own CSRF
  checks expect their own origin.

## 6. Hostile app: what is closed and what remains

**Hostile script in `A` cannot:**

- reach `D`, `R` or another resource's origin (DOM, globals, storage) [M f for distinct labels];
- reach the PC, certificate, SWSP, permit, session or host key;
- open another stream type or another resource;
- make `D` request a permit, change a label or origin, open a URL, or change `D`'s title;
- install a worker of its own (§8.3) [M f];
- outlive sign-out or deletion of the resource in browser storage (§8.4).

**It can:**

- do anything in its own origin: read the jar, HttpOnly cookies included; poison its Cache and
  IndexedDB; unregister Lem's worker (self-DoS);
- send HTTP and WebSocket requests to its own resource while a tab is open;
- exfiltrate its own cookie values (useful only to someone with another route to the upstream:
  Lem gives none without a permit);
- spoof UI inside its own frame;
- navigate itself away;
- open popups;
- make cookieless GET navigations into the user's other apps (§5.4).

That is what script on an ordinarily hosted site can do to its own site.

**Defect 5 (ADR-0001): closed.**

- Every remaining listener checks exact source and origin (§5.1).
- The content-frame listener no longer exists.
- Routing poisoning has nothing to poison: labels have no routing input, no remembered state and no
  frame-supplied input.

**Defect 6: narrowed to compromise of `R` itself.** That means a bug in Lem's runtime or vendored
xterm, or a compromised runtime delivery, which ADR-0002 §12 already counts as bootstrap trust.

- App content cannot drive the PC on any engine.
- A compromised `R` can relay its connection outside, within the permit's single-resource scope,
  while the tab is open plus ≤ 300 s (ADR-0002 §10). This is ADR-0002's "hostile frame relay",
  moved from "any app script" to "Lem's own frame code".

| Residual | Chromium | Firefox | WebKit (Safari; every iOS browser) |
|---|---|---|---|
| App script reaches PC, certificate, permit, session or another resource's storage | No | No | No |
| A compromised `R` relays its connection | Open. Closable by the dashboard generating the certificate (LATER, §12) | Open. Closable (LATER) | Open. Not closable: certificate transfer is refused [D `device-origins.md:304-316`; B-13] |
| App content shares a process with `D` (Spectre-class reads) | No in the cross-site layout; possible in the same-site layout | Same as Chromium [A] | Not guaranteed in either layout [A] |
| App content shares a process with `R` or with other apps of the profile | Possible (same site). Not if the suffix is on the PSL (§7.1) [A] | Same | Possible |
| HttpOnly within the origin | Meaningless; the jar is origin storage [D `device-origins.md:323-327`] | Same | Same |

`Origin-Agent-Cluster: ?1` on `R` and `A` responses is set as a hint. It guarantees nothing.

## 7. Domains, DNS and TLS

### 7.1 Lem Cloud (recommended layout)

| Name | Serves | Certificate |
|---|---|---|
| `app.<brand domain>` | Dashboard, CP API, signaling (`cp_origin`) | Ordinary (HTTP-01 or DNS-01) |
| `*.<usercontent domain>` | The runtime host: `R` and `A` labels only | One single-level wildcard, DNS-01 |
| `turn.<brand domain>` | coturn (ADR-0001) | Ordinary |

**Why a separate registrable domain for the suffix:**

- `A` becomes cross-site to `D`. The dashboard's `SameSite=Lax` cookie is then not sent on
  app-initiated requests. ADR-0002's `Origin` rule remains the load-bearing CSRF control in every
  layout (ADR-0002 §4, N-04).
- App script cannot toss or flood cookies onto `D`'s domain. `__Host-` already prevents fixation.
  Flooding (a 431 on every dashboard request) is the remaining harm.
- Chromium and Firefox put app content in a different process from the session-holding page.

**Usercontent domain rules:**

- It hosts nothing else, ever.
- HSTS with `includeSubDomains; preload`. A CAA record.
- The apex serves nothing.

**PSL (LATER, owner decision Q2).** Listing the usercontent domain on the Public Suffix List makes
every label its own site:

- gains: per-app process isolation, and no cookie tossing between labels;
- costs: inclusion takes weeks and is near-irreversible; every `A` becomes cross-site to its `R`,
  which must be re-run through B-4 to B-6.

### 7.2 Self-host minimum

- **DNS and certificate.**
  - One dashboard host, plus one dedicated suffix with a wildcard record `*.<suffix>` pointing at
    the CP.
  - One certificate covering `<dashboard host>` and `*.<suffix>`, which needs DNS-01 for the
    wildcard.
  - The suffix may sit under the same registrable domain (`*.u.lem.example.org`), or be the
    dashboard host itself (`*.lem.example.org`), as BitBang does.
- **Weaker in that layout:**
  - same-site with the dashboard, so cookie flooding can deny the dashboard;
  - no process separation from `D`.
  - The `Origin` rule, `__Host-` and the §8.2 resource-isolation headers still hold.
- **Labels are single-level only.** A wildcard matches one label, so per-label or per-machine
  certificates are not supported (no HTTP-01 per label).
- **LAN-only deployments** use the owner's own CA, installed on every client (an iOS profile for
  iPhones).
- **Front end** (Caddy or nginx):
  - pass `Host`;
  - drop `Cookie` and never set cookies on label hosts;
  - use header buffers large enough to drop flooded cookies rather than refuse the request
    (BitBang `server_instructions.md` §4).

### 7.3 Configuration

The CP (and runtime host) reads:

- `LEM_PUBLIC_ORIGIN`: the exact `cp_origin`, which is also `DASHBOARD_ORIGIN`;
- `LEM_ORIGIN_SUFFIX`;
- optional `LEM_ORIGIN_PORT`, for development.

**Startup checks** reject:

- a suffix that is itself a public suffix;
- a suffix whose label shape could match the dashboard host.

**Delivery to the browser.** The values are spliced into the served runtime at serve time, as
BitBang stamps `BUILD` [V `label.go:140-143`]. `R`, the bridge and the worker read constants, never
`location`.

**Runtime host (ALPHA: the CP binary, routing by `Host` before any CP route)**
[pattern V `main.go:222-233`]:

- **`R` hosts serve:**
  - `/__lem/rt` (no-cache, stamped);
  - `/__lem/assets/<hash>.*` (immutable).
- **`A` hosts serve:**
  - `/__lem/bridge`, `/__lem/clear`, `/__lem/sw.js` (no-cache, stamped, `Service-Worker-Allowed: /`);
  - `/__lem/assets/*`.
- **Every other path:** a navigation (`Sec-Fetch-Dest: document`, or any navigation to an `A` path)
  gets a static "open this from Lem" page; anything else gets 404.
  - It is never proxied, and never the start page for any path. BitBang does serve that
    [V `label.go:148-150`]; Lem does not need it, because `R` frames content only after the worker
    controls (§4).
- **Worker scripts.** A request carrying `Service-Worker: script` gets 403 for any path other than
  exactly `/__lem/sw.js` on an `A` host.

### 7.4 Local development and the end-to-end harness

**Development:**

- Dashboard at `http://lem.localhost:<port>`, suffix `lemuc.localhost`.
- `*.localhost` resolves to loopback and counts as a secure context. Under the PSL default rule,
  `lem.localhost` and `lemuc.localhost` are different sites, so development mirrors the cross-site
  layout. Chromium and Firefox [A]; WebKit [A, B-4].

**Harness** (PLAN's Docker topology):

- dnsmasq, a local CA, egress blocked.
- Profile X (default): `app.lem.test` and `*.lemuc.test`.
- Profile S (the self-host minimum): `app.lem.test` and `*.u.lem.test`.
- `evil.test`, a foreign site for framing and CSRF tests.
- `turn.lem.test`.
- Playwright runs Chromium, Firefox and WebKit. The full suite runs on X; §11.1 runs on both X and
  S.
- iOS Safari is checked by hand against a staging deployment, not in CI.

## 8. Runtime assets, CSP, worker lifecycle and cleanup

### 8.1 Assets (closes ADR-0001 defect 7)

- One runtime bundle (`web/runtime/`, TS, pnpm) produces content-hashed assets.
- `@xterm/xterm` and `@xterm/addon-fit` are pinned in the lockfile and recorded in
  `THIRD_PARTY_NOTICES.md`.
- Not carried from BitBang: eruda, web fonts, and the device-served pages `shellweb`, `fileshare`,
  `proxyweb` and `capbar`.
- **xterm configuration:**
  - links open only for `http:`/`https:`, with `noopener`;
  - OSC 52 clipboard writes are off (matching ADR-0004's `set-clipboard off`).
- CI fails if any built asset of `D` or of the runtime references an external origin (O-18).

### 8.2 Headers

| Response | Content-Security-Policy | Other |
|---|---|---|
| `D` | `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' wss://<cp host>; img-src 'self' data:; frame-src https://*.<suffix>; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` | `COOP: same-origin`; `CORP: same-origin`. The API rejects `Sec-Fetch-Site` other than `same-origin` when present. `nosniff`. `Permissions-Policy` denies camera, microphone, geolocation, USB, serial, HID and payment |
| `/__lem/rt` on `R` | `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'` (xterm inserts style elements [A]); `font-src 'self'; img-src 'self' data:; connect-src 'none'; frame-src <paired A origin>` (`'none'` for terminals); `worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors <DASHBOARD_ORIGIN>` | `Referrer-Policy: strict-origin` (the worker uses it for attribution); `Origin-Agent-Cluster: ?1` |
| `/__lem/bridge` | `default-src 'none'; script-src 'self'; frame-ancestors <paired R origin>` | `Origin-Agent-Cluster: ?1` |
| `/__lem/clear` | As the bridge, but `frame-ancestors <DASHBOARD_ORIGIN>` | — |
| App documents (built by the worker) | The app's CSP **minus** `frame-ancestors`, plus Lem's own header `frame-ancestors <R origin> <DASHBOARD_ORIGIN>`. `X-Frame-Options` is removed. The shim tag reuses the response's nonce when `script-src` has one; otherwise the exact shim URL is appended to `script-src`/`script-src-elem`. Nothing else is widened | `Referrer-Policy: same-origin` on navigations (as BitBang [V `label-sw.js:1155`]). No added `Access-Control-Allow-Origin` |

### 8.3 Worker lifecycle

- **Install and activate.** `skipWaiting` on install, `clients.claim` on activate
  [V `label-sw.js:44-45`].
- **Scope check.** On activation the worker checks `registration.scope === origin + "/"`, and
  otherwise unregisters itself and throws.
- **Script guard.** Every non-worker Lem script begins with a guard that throws inside a
  `ServiceWorkerGlobalScope`, so it cannot be installed as a worker. This is the second layer behind
  the `Service-Worker: script` refusal [A, B-10].
- **Versioning.**
  - `sw.js` and the entry documents are build-stamped and `no-cache`.
  - The bridge compares `get_build` with its own stamp. On a mismatch it calls `update()`, waits for
    the new worker, then reloads the content frame.
  - Protocol `v` mismatches close with an error.
- **Caching.** The worker never serves Lem code from Cache and never caches app responses in the
  alpha.
- **Cookie jar.** The jar is the worker's only state. It keeps `label-sw.js`'s parser and session
  sweep [V `:631-666`], with Lem's prefix rules.

### 8.4 Cleanup

**Bookkeeping.** `D` records `{user_id, core}` in its own `localStorage` (`lem.origins.v1`) for every
content origin it creates. `R` origins store nothing, so they need no cleanup (checked by O-15).

**`/__lem/clear`.** `D` frames it hidden.

1. The page acts only after a `clear {v:1}` message from `window.parent`, which must be
   `window.top`, with origin `DASHBOARD_ORIGIN`. Framed anywhere else, it does nothing.
2. It removes, in this origin's partition:
   - worker registrations;
   - Cache API caches;
   - every IndexedDB database (`indexedDB.databases()` [A, B-7]);
   - `localStorage` and `sessionStorage`;
   - script-visible native cookies.
3. It replies `cleared {ok}`.

`Clear-Site-Data` is not used: it cannot tell who framed the request.

**When cleanup runs:**

| Event | What is cleared |
|---|---|
| Sign-out | Before `POST /auth/logout`, bounded at 5 s: close every `R` (the PCs end), then clear every recorded entry. Failures stay pending |
| Signing in as a different user | Before rendering, clear entries recorded for any other `user_id`. This covers a crash, or a closed browser, without sign-out |
| Successful `app.delete`, or the owner dismissing an `unknown` app | That app's entry. An `unknown` resource (ADR-0004 §8, T37) is never cleared, since its ID may come back |
| Every `D` load | Pending retries |

## 9. Compatibility policy

| App behaviour | Alpha behaviour | Known or test |
|---|---|---|
| Registers its own worker | Refused (§7.3, §8.3). PWA offline features are absent | Known [M f]; O-05 |
| Sets CSP | Kept, except `frame-ancestors`; minimal shim allowance (§8.2) | B-12 (nonce, `strict-dynamic`, hash-only) |
| `X-Frame-Options` | Replaced by Lem's `frame-ancestors` | Known [V `label-sw.js:774-787`] |
| COOP | No effect in a frame | Known |
| Needs `crossOriginIsolated` (COOP+COEP, SharedArrayBuffer) | Unsupported. The worker detects both headers on the top app document, and `D` shows "needs a top-level tab (not yet supported)" | B-12 |
| Absolute redirect to its own upstream authority (`127.0.0.1:P`, `[::1]:P`, `localhost:P`) | Rewritten to the `A` origin, keeping path, query and fragment. Any other `Location` is passed through, and the frame leaves the app. The host never follows redirects (ADR-0004 T19) | Unit test plus B-12 |
| Absolute URLs built from `Host` in bodies | Not rewritten. They break as mixed content | Known [A on the agent's `Host`, I-5] |
| Cookies | The jar implements Path, Expires/Max-Age, HttpOnly (hidden from the `document.cookie` mirror), Secure (kept; the origin is https), Domain (dropped) and the prefixes. Unattributed requests carry none (§5.4) | Unit tests ported from `lem-app-sw.js` |
| WebSocket, SSE, uploads, ranges, large bodies | Shim plus worker streaming. Subprotocols need I-1 | Measured on BitBang's worker: SSE > 60 s, 100 MB each way [M]; Vite HMR in B-12 |
| OAuth/OIDC against an external IdP (redirect or popup callback) | Unsupported. The callback lands at top level, outside `D`'s storage partition, where there is no worker | Known |
| Frame-busting, `top !== self`, `window.opener` popups to its own origin | Break, or get the "open from Lem" page | Known |
| Camera, microphone, geolocation, WebAuthn, payment | Denied | Known |
| Windows without service workers (private modes; policy) | Apps show an actionable error; terminals still work | B-8 |
| Safari/iOS | Partitioned worker and storage in a frame under `D` [A, B-4, B-6]; ITP eviction of partitioned data [A, B-6]. A backgrounded tab ends the PC within the lease (ADR-0002 Q2) | B-4, B-6; manual iOS |

**Isolated top-level tab** (LATER). It is offered when the worker detects the cross-origin-isolation,
OAuth or frame-busting cases above, or the engine refuses the framed worker.

- **Sketch:** `D` (with `COOP: same-origin-allow-popups`) opens `R` at top level with an opener.
  `R` keeps the §5.2 protocol over `window.opener`, and frames `A` as today.
- **Consequence:** `A` storage then sits in a different partition, so it is a separate cookie jar.

There is no fallback to a cloud reverse proxy, ever (brief §6.4).

## 10. Changes to the forked runtime

| Upstream | Change |
|---|---|
| `bootstrap.js` HMAC label and secret, `targetFor`, `bb-routing`, `onRouting`, `onOpen`, `onLocation`, PIN, `prove`/`encryptVerifyPayload`, challenge memory [V `:602-680`, `:735-976`] | Deleted. Rewritten as the dashboard's runtime-frame controller: §3.1 labels, §5.2 protocol, the ADR-0002 permit flow |
| First-dot `TOP_ORIGIN`, `PARENT_HOST`, `LabelHost`, and `label + '.' + location.host` [V `connection.js:37-40`, `label-sw.js:49`, `label.go:48-61`, `bootstrap.js:711`] | Configured constants (§7.3) and the exact Host regex |
| Signaling socket and PC in the connection frame; no `certificates` [V `connection.js:3162-3199`, `:3232-3240`] | Signaling moves to `D` (ADR-0002). `R` creates the PC with `certificates:[fresh ECDSA P-256]` |
| Content frame same-origin with the PC; `__bitbang.pc`; source-only listener; magic `/__bitbang/<type>`; `bb-*` "never rename" vocabulary [V `connection.js:4207-4215`, `:3967-4004`, `:1781-1822`] | `R`/`A` split; no globals; no content listener; SYNs fixed by `R` (§5.4) |
| Worker `config`/`debug`/eruda from any client [V `label-sw.js:154-176`, `:1083-1085`]; device UI files from the device, cached in Cache [V `:586-590`, `:738-765`]; `ACAO *` [V `:1139-1141`] | Deleted |
| `attributable` GET fallback with cookies [V `label-sw.js:613-628`] | Cookieless, with `Origin: null` (§5.4) |
| `frame-ancestors 'self' <parent>` [V `label.go:101`, `label-sw.js:786`] | Exact `R` plus `D` (§8.2) |
| Start page for every label path; plugin files on label hosts [V `label.go:126-131`, `:148-150`] | Fixed allowlist per role; the rest gets a refusal page or 404 (§7.3) |
| xterm from jsDelivr; device-served terminal page [V cli `shellweb/static/index.html:6,36-37`] | Bundled into `R` (§8.1) |
| WebSocket subprotocols dropped [V `connection.js:1787-1793`] | Forwarded (I-1) |

## 11. Required tests

### 11.1 Hostile app and isolation

The hostile test app runs on both agent containers. Each row plants the attack and **fails when the
named control is removed**. Where a listener has two checks, each check is disabled in turn by a
test hook, and the case built to pass only the other check must then fail (the ADR-0002 N-30 style).

| ID | Attack, with expected result | Control removed to show failure |
|---|---|---|
| O-01 | Label vectors, including pairs that differ only in `cp_origin`, `user_id`, `machine_id`, `resource_id` or role, plus str16 reject cases → every label distinct and matching | Drop any input: a pair collides |
| O-02 | `D` (hook) sends `R_X` an `init` for resource Y → `R` refuses and opens nothing | `R`'s label recomputation |
| O-03 | App script reads `parent`/`top`/`opener` documents, `__lem*` and `__bitbang*` on every reachable window, and walks IndexedDB for an RTCCertificate → SecurityError, undefined or none. The bridge, same-origin by design, holds only the port | Serve content in `R`'s origin (the BitBang layout): `R`'s globals are reachable [M f] |
| O-04 | App A1 plants canaries in jar cookies, Cache, IndexedDB and `localStorage`; probes run from A2 (same machine), A3 (other machine), a terminal's `R` and `D` → none visible | Drop `resource_id` from the derivation: A1 = A2 |
| O-05 | App registers `/evil-sw.js`, `/__lem/shim.<h>.js` (scope `/__lem/`) and `/__lem/sw.js` (scope `/x/`), and plants a forged bridge and `sw.js` in Cache; then reload → only Lem's `sw.js` at `/`, and the bridge's build stamp matches the network | Each separately: the `Service-Worker: script` refusal; the script guard; the scope self-check; never-from-cache |
| O-06 | Every R→D type posted from app content to `top`, from a popup it opened, from a hook-navigated `R` frame on `evil.test` (right source, wrong origin), and from an extra frame on `R`'s origin (right origin, wrong source) → no state change, and no `POST /v1/connections` | `D`'s origin check; `D`'s source check |
| O-07 | Every D→R type posted to `R` from the content frame, and from the content frame navigated to `evil.test` → no `setRemoteDescription`, no close | `R`'s source and origin checks (hook as in O-06) |
| O-08 | A hook-compromised `R` posts `fp` and `state:closed` unprompted → no permit request, no reconnect. A click, or a host close relayed by the CP, does reconnect, up to the rate limit | "No frame message causes a permit" (ADR-0002 N-30) |
| O-09 | Through its port the app sends `open` with extra `type:"terminal"`, `resource:"trm_…"` or `resource:<other app>`, or a path of `/__bitbang/shell`; and calls `new WebSocket('/__bitbang/shell')` → the host's SYN log shows only `{http\|websocket, own app_…}`, with the path as a literal | `R` taking fields from the message (the host-admission layer is ADR-0004 T1/T2 and ADR-0002 N-18, tested alone) |
| O-10 | Every BitBang message (`routing`, `open`, `bb-open`, `bb-open-cap`, `bb-navigate`, `navigate`, `location`, `title`) posted to every reachable window; reload `D`, open A1 and A2 → origins equal the vectors, A1 ≠ A2, `D`'s URL and title unchanged | Reintroduce any frame-supplied label or routing input |
| O-11 | A2 POSTs a form into a frame of an A1 URL, makes a `rel=noreferrer` GET, and runs `fetch`/`img` against A1 → A1's upstream sees no POST and a GET with no cookies and `Origin: null`; the fetch never reaches it (404 from the runtime host) | The worker's attribution check |
| O-12 | `evil.test` frames `D`, `R`, the bridge, `/__lem/clear` and an `A` path, and opens them at top level → `D` and `R` are blocked; the rest show the refusal page; no connection; no worker in evil's partition; `clear` deletes nothing | `frame-ancestors` on each; the parent/top check in `clear` |
| O-13 | App content calls `D`'s API: credentialed GET, `no-cors` script and img, POST, a WSS upgrade → POST and WSS refused (ADR-0002 N-04); the GETs refused by the `Sec-Fetch-Site` rule; run in profiles X and S | The `Sec-Fetch-Site` rule (`Origin` is N-04's) |
| O-14 | Hostile terminal output: OSC 52 set-clipboard, OSC 8 links to `javascript:` and `data:`; the user clicks → clipboard unchanged, no script, no navigation | xterm link-scheme filter; OSC 52 off |
| O-15 | U1 opens A1 and plants canaries, then signs out → within 5 s A1 has no jar, Cache, IndexedDB, `localStorage` or worker (probed by a hook bridge), and `R`'s storage is empty. Variant: U1 closes the browser without signing out, U2 signs in → U1's entries are cleared before U2's inventory renders | Cleanup on sign-out; cleanup on a user change |
| O-16 | Delete an app → its origin is cleared. An `unknown` app is not cleared until dismissed | Deletion cleanup; the ADR-0004 T37 rule |
| O-17 | Header snapshot for every `D`, `R`, bridge, `clear`, `sw.js` and app-document response matches §8.2. A hook-injected inline script in `D` does not run | CSP and header emission |
| O-18 | Egress blocked and CSP reports collected → zero violations and zero external requests over the full alpha flow; the static scan of built assets is clean | Vendoring (point xterm at a CDN: the terminal fails to load and the scan fails) |
| O-19 | Runtime host configured with the two-label suffix `a.b.lem.test`: Hosts `r<core>.b.lem.test`, `r<core>.a.b.lem.test.evil.test` and `x<core>.a.b.lem.test` → 404. `R`'s `DASHBOARD_ORIGIN` equals the configuration, not the first-dot result | Configuration in place of first-dot derivation |

### 11.2 Browser tests

These run in Playwright on Chromium, Firefox and WebKit, in profiles X and S. A manual pass on iOS
Safari covers B-4, B-6 and B-8. ADR-0002's B-1 to B-3 also apply.

- **B-4:** worker registration and control in `A` under `R` under `D`.
- **B-5:** the port chain from worker to bridge to `R` survives a worker restart mid-session. It is
  forced via CDP on Chromium and by idling on Firefox; WebKit cannot be forced, so it is time-based.
- **B-6:** the jar and IndexedDB survive a reload and a browser restart in the partitioned context.
  WebKit's ITP after 7 days is checked by hand.
- **B-7:** `/__lem/clear` empties the partition, and `indexedDB.databases()` exists.
- **B-8:** service-worker availability in private windows, and the actionable error.
- **B-9:** `generateCertificate`, the PC and DTLS work in a sandboxed cross-site frame, relay-only
  included.
- **B-10:** each engine sends `Service-Worker: script`.
- **B-11:** the `Origin` and `Sec-Fetch-Site` values on requests from `A` to `D`, in each layout.
- **B-12:** the compatibility apps: strict CSP (nonce, `strict-dynamic`, hash-only), `X-Frame-Options:
  DENY`, COOP+COEP, the Vite dev server with HMR, absolute redirects, cookie login, and an upstream
  `Origin` check.
- **B-13** (for the LATER pinning): `postMessage` of an RTCCertificate from `D` to `R`, per engine.

## 12. LATER

- **The isolated top-level tab** (§9).
- **Certificate pinning.** `D` generates the certificate and transfers it to `R` on Chromium and
  Firefox. It is defence in depth against a compromised `R` (§6). WebKit refuses it.
- **Public Suffix List** listing for the usercontent domain (§7.1).
- **Per-app permissions** (camera and microphone). The prompt names `D`, so one grant covers every
  app; that has to be designed first.
- **Possible features:**
  - address-bar mirroring of the app path, and new tabs for app links;
  - HTTP caching in the worker;
  - Trusted Types on `D`;
  - a CDN for the runtime host;
  - custom app domains;
  - MediaStream and video.
- **Sharing.** It needs no label change: `user_id` is already the viewer.

## 13. Alternatives rejected

| Alternative | Why rejected |
|---|---|
| Origin per device (the brief's starting point), or per device plus target (BitBang) | One machine's apps and terminals would share cookies and storage, and the target came from a guess the frame could poison |
| App content on the PC's origin (BitBang today) | That is defect 6: app script drives the PC and speaks to the top page as the runtime frame [M f] |
| PC in `D`, with the worker given ports from the top page (BitBang's spike model) | It contradicts ADR-0002 §3's custody split, and puts host-fed SWSP parsing in the session origin. It is stronger only against a compromised `R`; pinning (LATER) covers most of that |
| Terminals on `D` | §3.3 |
| A per-browser HMAC secret in labels | It protects nothing that Lem relies on. If storage is evicted or cleared, every label changes and every app logs out. It cannot be tested with fixed vectors |
| Nested labels (`<res>.<machine>.<suffix>`) | They need a certificate per machine; a wildcard covers one level |
| Stripping the app's CSP (Lem's current worker) | It removes the app's own XSS defences |
| A same-site suffix as the only Lem Cloud layout | No process separation from `D`, and cookie flooding against the dashboard |

## 14. Consistency notes and open issues for the architect

- **I-1. ADR-0004 §6.3: the `websocket` SYN lists only `{type, resource, pathname}`.**
  - Upstreams need the jar's `cookie`, which the fork already sends [V cli `websocket.go:99,178`].
  - They also need `sec-websocket-protocol`, which the fork drops [V `connection.js:1787-1793`].
    Vite HMR selects on the `vite-hmr` subprotocol [A].
  - Proposal: a `headers` field filtered like `http`'s, and the selected subprotocol returned in the
    response.
- **I-2. ADR-0002 §3 table and §12 "Hostile script in a resource origin".** Both assume app script
  shares the PC's origin, and §9 names certificate pinning as "ADR-0003's step".
  - Under §4 here, app content runs in `A` and cannot relay. The relay needs script in `R` (Lem
    code). Pinning becomes LATER defence in depth.
  - No protocol change. The table should list `R` and `A` separately, and the §12 line should be
    restated as in §6 here.
- **I-3. ADR-0002 §8.1 allows 1–16 terminal scopes per connection permit.** One origin per resource
  means one scope per permit, so the multi-scope form is unused in the alpha. Keeping it or dropping
  it is ADR-0002's call.
- **I-4. ADR-0002 N-30 reconnects.** They are implemented as top-page decisions only: a click, or a
  host close relayed by the CP. The "3 per 5 min" limit is provisional here; ADR-0002 names none.
- **I-5. ADR-0004 does not state the `Host` header the agent sends upstream.** §9's redirect rule and
  `Origin` value assume the upstream literal authority [A].
- **I-6. ADR-0004 §8 and T37.** Cleanup (§8.4) never clears an `unknown` resource. This is consistent
  with ADR-0004; it is noted because §8.4 depends on that contract.

## 15. Open questions for the owner

1. **Q1: Lem Cloud domains.** A dedicated usercontent registrable domain, used for nothing else, next
   to `app.<brand domain>`.
   *Recommend:* yes; register it now, so that the alpha harness and cloud layouts match.
2. **Q2: Public Suffix List** listing for that domain.
   *Recommend:* defer until after the alpha, and decide before public sign-up. It is near-irreversible
   and needs B-4 to B-6 re-run.
3. **Q3: Sign-out clears all Lem app data in that browser profile**, logging the user out of their
   apps.
   *Recommend:* yes by default. A "keep app data on this device" option is LATER.
4. **Q4: Self-host minimum.** Support the same-site layout, documented as the minimum with its
   weaker properties; cross-site is recommended.
   *Recommend:* yes.
5. **Q5: App permissions in the alpha.** `clipboard-write` and `fullscreen` only.
   *Recommend:* yes. Camera and microphone wait for a per-app design, because the prompt names the
   dashboard.
6. **Q6: Alpha non-goals.** Apps that need their own service worker, cross-origin isolation, OAuth
   callbacks or top-level context get an actionable error. The top-level tab is LATER.
   *Recommend:* accept, and publish the §9 table as the supported-app matrix.
7. **Q7: Runtime host.** Served by the CP binary (Host routing) in the alpha; a CDN later.
   *Recommend:* yes. One binary, as PLAN decision 2 says.
