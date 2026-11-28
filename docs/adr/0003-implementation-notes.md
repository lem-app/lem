# ADR-0003 implementation notes: the browser side

- **Status:** implementation record for branch `feat/browser-runtime`; for review.
- **Date:** 2026-11-28
- **Code:** `internal/control/web/` (resource frames, worker, shims), `web/dashboard/` (D),
  `internal/protocol/origin.go` and `protocol/vectors/origin-v1.json` (labels),
  `web/tests-runtime/` (Playwright against fakes).

Where ADR-0003 is silent, or disagrees with the wire contract, the wire contract wins for message
shapes. Each such place is listed here. Items marked **contract change** edit
`internal/protocol/wire/schema.json` on this branch and need the CP and agent workstreams' agreement.

## A. Gaps between ADR-0003 and the wire contract

1. **Who verifies HP.** The task brief asked the frame to "receive the permit … and verify the host
   proof". ADR-0002 §3, ADR-0003 §4 (the frame "never holds the permit or host key") and the frame
   channel's `offer` (no `permit`, no `hp`) all say D verifies. Implemented as the contract says: D
   runs `verifyOffer` (lem-protocol.js) before it posts `offer`, so before the frame's
   `setRemoteDescription`; the frame re-applies the strict fingerprint grammar to the SDP it applies.
2. **The selected path (direct/relay).** The frame channel had no member for it. **Contract change:**
   `state` gains optional `path: "direct"|"relay"`, sent with `open`; display only.
3. **Who the dashboard is.** D needs the viewing user's ID (the label input of §3), the tenant an
   approval names, and whether step-up is needed. **Contract change:** `me.response`
   (`GET /v1/me`), aligned with the control plane's own `/v1/me` on trunk
   (`{user{id,issuer,email?,name}, tenant{id,name}, step_up_fresh, cp_origin}`); `email` is absent
   when the account has none, and the dashboard says so ("No email on this account"). D refuses a
   `/v1/me` whose `cp_origin` is not its own origin. Also added: the `internal` (500) problem code,
   and `alias` optional in `enrollment.approve.request` (a replacement keeps the alias). These mirror
   what `feat/control-live` is adding; at integration that branch's text wins.
4. **Configuration delivery.** §8.4 says values are "spliced into the served runtime, as upstream
   stamps BUILD". Placeholders: `__BB_BUILD__`, `__LEM_PUBLIC_ORIGIN__`, `__LEM_ORIGIN_SUFFIX__`,
   `__LEM_ORIGIN_PORT__` (empty for the default port), in `lem-config.js`, `label-sw.js`,
   `label-start.html`/`term.html` (build comment) and the dashboard's `index.html` (three `<meta>`
   tags). The CP must replace **every** occurrence (upstream's `buildStamp` replaces one). An
   unspliced file fails closed: the placeholders fail validation and the frame stays inert.
5. **Stream 0 after the data channel opens.** ADR-0002 §9 names only `session.hello {cid}`. The
   frame expects, and the agent must send: host → `{type:"session.hello",cid}` as the first stream-0
   frame (SYN flag), browser → `{type:"connect",version:4}`, host → `{type:"ready",negotiated_version}`
   (2–4), then SWSP v4 `window_update`/`stream_reset`. Anything else first closes the connection.
6. **SYN payloads** (ADR-0004 §6.3): `http` `{type,resource,method,pathname,headers[,contentLength]}`
   (`contentLength` kept from the fork for bodies); `websocket` `{type,resource,pathname,headers}` with
   `headers.cookie` (the jar), `origin` (the page's real origin, §E0), `sec-websocket-protocol`; the host's SYN reply payload `{protocol}` carries the
   selected subprotocol (must be one requested). `terminal`
   `{type,resource,mode:"control",cols,rows}`, DAT tags as the fork's shell (0 stdin, 4 resize
   `u16le cols,rows`; 1 stdout, 2 stderr).
7. **Signaling path and sign-in URLs.** The contract says "WSS on cp_origin". D dials
   `wss://<cp>/v1/signaling`; sign-in is `GET /auth/login?return_to=`, step-up
   `GET /auth/step-up?return_to=` (trunk's routes).
8. **COOP+COEP apps.** §10: "the worker detects it and D explains". No frame message exists to tell D;
   the worker logs only. Needs a `state` reason or a new message (LATER).
9. **Vector file location.** §3 names `protocol/origin-v1-vectors.json`; the brief asked for
   `protocol/vectors/`; the file is `protocol/vectors/origin-v1.json`.
10. **Development origin.** §8.4 says `http://lem.localhost`; `validateOrigin` refuses http (ADR-0002
    D2), so the frames would stay inert. The correction being made upstream (`https://lem.localhost`
    with a local CA) is what this code needs.
11. **Hashed, immutable assets** (§9.3). There is no build step for the runtime, so its files are
    served by name, `no-cache`, under `/__bitbang__/` on both kinds of label host. The dashboard's
    Vite assets are hashed and immutable.

## B. Readings taken where ADR-0003 is silent

- **Frames act only as direct children of the top** (`parent === top`), at their entry path
  (`/__bb/start` for apps, `/__bb/term` for terminals), on `https:`, at the configured port.
- **`prepare` ends any connection the frame still has** and makes a fresh certificate; an `offer` is
  taken only for the certificate just reported, once.
- **Relay-only in the frame**: `iceTransportPolicy: "relay"` and a filter dropping any non-relay
  local candidate.
- **D's reconnect cap** counts reconnects only (the first connection is free); a click and a
  CP-relayed `connection.closed` other than `revoked` are reconnects; `revoked` never reconnects.
- **Unattributed responses keep no cookies.** §6.2 says unattributed requests carry none; their
  `Set-Cookie` is dropped too, so another origin cannot plant cookies in an app's jar.
- **Shim admission.** In each policy restricting scripts, the effective directive gets the app's own
  nonce on our tags if it has one, else the preamble's hash (unless the directive allows inline
  script without hashes/nonces: a hash would switch `'unsafe-inline'` off) and the two exact shim
  URLs. A `'strict-dynamic'` policy without a nonce ignores host sources, so the shim does not load
  there: a B-12 case, recorded.
- **Same-origin new-tab links and popups** open in the content frame (a top-level load would get the
  refusal page); cross-origin links get `target=_blank rel="noopener noreferrer"`.
- **`/v1/me` origin check** (A3) and the tenant come only from `/v1/me`, never from storage.

## C. Findings

- **xterm 5.5.0 does not strip ESC from pasted text** in bracketed-paste mode (`lib/xterm.js`:
  `bracketTextForPaste` only wraps). App. B said it does. `term.js` takes the paste event first and
  removes ESC and 8-bit CSI before `term.paste`.
- **xterm 5.5.0 implements no title report** (`CSI 21 t` has no case in its handler) and refuses
  non-http OSC 8 links itself unless `allowNonHttpProtocols` is set. `windowOptions` all false and
  `term.js`'s scheme filter are therefore second layers today; the O-13 specs guard an xterm
  upgrade. The link filter's mutation removes both layers; there is no title-report mutation.
- **A worker's re-fetch of a navigation loses `Sec-Fetch-Dest: document`** (Chromium sends `empty`,
  mode `navigate`; measured in the harness). Upstream answered top-level documents with
  `respondWith(fetch(req))`, so the server saw a frame-like request and served the start page, not
  the refusal page. The worker now leaves top-level documents to the browser's own fetch (§6.1
  "goes to the network" read literally); the CP keys the refusal page on `Sec-Fetch-Dest: document`.
- **An own `__proto__` does not survive `postMessage`** (structured clone, Chromium): that O-06 case
  is tested on parsed values (`lem-frame.test.mjs`, wire vectors), not through a real frame.
- **External popups are a weak sender for O-04/O-05.** D's COOP `same-origin` is expected to sever
  the opener of a cross-origin popup even when an app frame opened it (not isolated by a test), so
  the popup specs pass on two layers. The specs that carry the mutation evidence use another app's
  frame (`window.top.frames`) as the cross-origin sender, which COOP does not stop.
- **Firefox and WebKit raced init.** The frame dropped a `prepare` that arrived while init's
  WebCrypto host check was still running; messages are now handled in order behind init.
- **Harness limits on Firefox** (Playwright, this container): a second connection in one app origin
  (after a reload, or a second tab) gathers no candidates, as `e2e/README.md` already records, so
  O-12 and O-15 are `fixme` there; a synthetic paste event's `clipboardData` is ignored, so the paste
  test is skipped there. On WebKit a frame refused by `frame-ancestors` keeps its URL, so O-10 checks
  the document, not the URL.
- **Defect 6 narrowed, residual stated** in `internal/control/web/app-frame.js`: the `__bitbang`
  globals, the PC handed to the page and the magic stream path are gone; app script still shares the
  connection frame's realm and can reach the PC (§7).
- **The existing e2e harness (`e2e/`, `scripts/e2e.sh`) targets the old bitba.ng flow**
  (`bootstrap.js`, per-device labels, fragment routing). This branch replaces the runtime that flow
  ran, so those specs no longer describe it; the integration task rewrites them. Not run here.
- **`internal/control/handler/label.go`** (upstream's label host) still serves upstream's 16-character
  labels and its own asset list; the new CP replaces it. Its Go tests still pass against the edited
  files (they check only script tags they can see).

## D. What the control plane must serve

For `LEM_PUBLIC_ORIGIN` = D (e.g. `https://app.lem.gg`) and `LEM_ORIGIN_SUFFIX` (e.g. `u.lem.gg`);
`web/tests-runtime/fakecp/server.mjs` is an executable reference.

**D host:** `web/dashboard/dist` (index.html for `/`, `/machines/*`, `/enroll`, `/workspace`, spliced;
`/assets/*` immutable), with `Content-Security-Policy: default-src 'self'; script-src 'self';
style-src 'self'; connect-src 'self' wss://<D host>; frame-src https://*.<suffix>[:port];
worker-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `nosniff`,
and `Permissions-Policy: camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(),
payment=()`. API used by D: `GET /v1/me`, `GET /v1/machines`, `GET /v1/machines/{id}/resources`,
`POST /v1/connections` (201), `POST /v1/operations` (202, results as signaling `operation.result`
by the document's key), `POST /v1/enrollments/lookup`, `POST /v1/enrollments/approve` (204;
`reauth_required` → step-up), `POST /auth/logout` (204, empty body, sent with `keepalive`),
`GET /auth/login?return_to=`, `GET /auth/step-up?return_to=`, and `wss://<D>/v1/signaling`
(cookie + exact Origin).

**Label hosts** (`^[ar][a-z2-7]{20}\.<suffix>$`, lowercased, port stripped; `protocol.IsOriginHost`):
ignore cookies; a request with `Sec-Fetch-Dest: document` gets a static refusal page (no script); a
request with `Service-Worker: script` gets a script only on an a-host, at exactly
`/__bitbang__/label-sw.js`, no query, with `Service-Worker-Allowed: /`; everything else is 404 for it.

- **a-hosts:** `/__bb/start` → `label-start.html` (`script-src 'self'; frame-src 'self';
  frame-ancestors <D>`, `Referrer-Policy: same-origin`, `Origin-Agent-Cluster: ?1`); `/__bb/clear` →
  `clear.html` (`script-src 'self'; frame-ancestors <D>`); `/__bitbang__/` + `runtime-common.js
  app-frame.js connection.js lem-frame.js lem-label.js lem-config.js lem-protocol.js lem-wire.js
  lem-wire-frame.js device-shim.js ws-shim.js clear.js`; any other path → the start page.
- **r-hosts:** `/__bb/term` → `term.html` (`default-src 'none'; script-src 'self'; style-src 'self'
  'unsafe-inline'; font-src 'self'; frame-src 'none'; worker-src 'none'; frame-ancestors <D>`,
  `Origin-Agent-Cluster: ?1`); `/__bitbang__/` + `term.js term.css connection.js lem-frame.js
  lem-label.js lem-config.js lem-protocol.js lem-wire.js lem-wire-frame.js
  vendor/xterm-5.5.0/lib/xterm.js vendor/xterm-5.5.0/css/xterm.css
  vendor/addon-fit-0.10.0/lib/addon-fit.js`; nothing else.

Runtime files are served `no-cache`, spliced (A4). Relaying: by `cid` to the opening socket only,
as `docs/protocol/messages.md` says; `connection.closed` from the host is relayed (D reconnects).

## E0. Against the agent-transport workstream's notes and the Origin ruling

Matches `feat/agent-transport`: HP verified (by D) before the frame answers; `session.hello{cid}`
first, then `connect{version:4}`; SYNs carry `resource`, `terminal` with `mode:"control"`; header
names are lower-cased, so unique case-insensitively; a `stream_reset` (any code, `not_found`
included) ends that stream only; none of the legacy fields or stream types are sent.

**Origin, per the coordinator's ruling** (ADR-0003 §6.2 being amended on `feat/agent-resources`):
an attributed unsafe HTTP request and every WebSocket open carry the page's real origin
(`https://a<core>.<suffix>`, the connection frame's `location.origin`; the frames keep
`allow-same-origin`, so it is never `null`); GETs and unattributed requests carry none (nothing is
synthesised: the worker never sees the browser's own `Origin`); a same-origin referrer is forwarded
as `Referer`. The agent rewrites both to the upstream's origin and refuses an unsafe method or
WebSocket open whose `Origin` is present and different. The fake host applies the same rule, and
the `Origin:` spec (with mutation `true-origin`) checks it. This replaces this branch's first
reading (the frame sent the upstream's literal authority, and `null` for unattributed requests).

## E. What the agent must do

Speak the contract's `connection.*` messages; build the PC only after the permit checks, relay-only
when `trn` or `transport` says `relay`; sign `M_host` over the offer's single sha-256 fingerprint;
check `fp_B` against `cnf` before `SetRemoteDescription` and the peer certificate after DTLS; create
one data channel and send the stream-0 handshake of A5 first; answer SYNs per A6, admitting each
against the lease (only the permit's resource, kind and action); reply to a websocket SYN with
`{protocol}`; send `connection.closed` when it ends an established connection. The fake host
(`web/tests-runtime/fakehost`) does all of this except permit verification.

## F. O-rows: covered here, and left for the integration task

Covered against the fakes (`web/tests-runtime/tests/specs/`, Chromium; most also on Firefox and
WebKit), or in unit tests: O-01 (Go and Node vectors), O-02, O-03, O-04, O-05, O-06 (browser plus
`lem-frame.test.mjs`), O-07 (frame-built SYNs), O-08, O-09, O-10, O-11, O-12, O-13, O-14, O-15,
O-15b, O-16, O-17; ADR-0002 N-19 and N-30 (browser half), B-9 relay-only, and the shim under nonce
and `'self'` CSPs.

Left for integration, with what each needs:

- **O-07, host half:** the real agent's per-SYN admission (ADR-0004 T1/T2, ADR-0002 N-18) behind
  the same frame; the fake host only checks the permit's resource.
- **O-08, O-09, O-10, O-12 against the real CP:** its label-host rules (refusal on
  `Sec-Fetch-Dest: document`, `Service-Worker: script` only for the exact worker path, cookies
  ignored) and its headers; the fake CP is the reference.
- **O-14 end to end:** the real CP's CSP on every response, and egress checked on the whole
  topology (the e2e harness's DNS log).
- **O-15/O-15b/O-16 with real revocation:** `POST /auth/logout` revoking the session and the CP
  sending `policy.revoke` so the real agent closes the connections (the fake host closes on it).
- **O-17 with real host closes** (lease end, revocation): the agent's `connection.closed` reasons.
- **O-18:** a 10-minute SSE stream and a 2 GB download through the real agent's HTTP handler
  (keepalive), Firefox and Chromium.
- **O-19:** two tabs on one app, a tab closed mid-download, through the real agent.
- **O-20:** 700 KB of `Domain=` cookies against the real CP's header limits and cookie stripping;
  the CP's startup refusals (public-suffix suffix, dashboard host matching the regex). The regex
  itself is in the origin vectors.
- **ADR-0002 N-20/N-22** (host side of fingerprint substitution, post-DTLS certificate check) with
  the agent; **B-1 to B-12** and profile X (`*.lemuc.test`) across engines; iOS by hand.
