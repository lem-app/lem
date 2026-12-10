# The BitBang fork: upstream tracking and patch ledger

Lem Engine (`cmd/lem`, `internal/engine/`), the control plane (`cmd/lem-control`,
`internal/control/`) and browser runtime (`internal/control/web/`) are a fork
of BitBang (ADR-0001). This file says how to compare them with upstream, and
records every change Lem makes to an imported file. Licences and the path
mapping are in [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).

## Pins

| Repository | Commit |
|---|---|
| richlegrand/bitbang-cli | `4d1610a5d68041298fe20431e04834974aaa0b84` (`0.5.4-2-g4d1610a`) |
| richlegrand/bitbang-server | `dbad2a72e5f661e756140c8d33cc77516e17b0e5` |

Upstream changes are pulled deliberately, never automatically. Moving a pin
is its own reviewed change: update the SHAs here, in `THIRD_PARTY_NOTICES.md`
and in `scripts/fork-upstream.sh`, and add a ledger entry for every file the
sync touches.

## Comparing with upstream

`scripts/fork-upstream.sh` holds the executable path mapping. It reads the
upstream checkouts with `git cat-file` at the pinned SHAs (their working
trees do not matter) and never builds or runs upstream code. It expects the
checkouts under `$LEM_UPSTREAM_DIR` (default `$HOME/dev/lem-upstream`):

```bash
git clone https://github.com/richlegrand/bitbang-cli    "$HOME/dev/lem-upstream/bitbang-cli"
git clone https://github.com/richlegrand/bitbang-server "$HOME/dev/lem-upstream/bitbang-server"
```

```bash
scripts/fork-upstream.sh map                 # every imported file: repo, sha, upstream path, Lem path
scripts/fork-upstream.sh status              # which imported files differ from upstream at HEAD
scripts/fork-upstream.sh diff internal/engine/session/session.go   # one file vs upstream
scripts/fork-upstream.sh verify <rev>        # all imported files byte-identical at <rev>
```

`verify` passes only on the verbatim-import commit (`fork: import BitBang cli
and server verbatim`; find it with `git log --grep 'import BitBang cli and
server verbatim'`). It prints `files: 266  mismatches: 0` there.

To review an upstream commit for cherry-picking, diff it in the upstream
checkout, then map each path with `scripts/fork-upstream.sh map`.

## Patch-ledger rule

**Every change to an imported file is listed below with its reason**, in the
same commit as the change. "Imported file" means any Lem path printed by
`scripts/fork-upstream.sh map`. A change without a ledger entry is incomplete
and should not pass review; `scripts/check-patch-ledger.sh` fails a branch
that changes an imported file and not this one. The set of files `status` reports as modified or
absent must equal the set the ledger accounts for.

Group entries by commit. Name files individually unless a single mechanical
rule covers the whole group, in which case state the rule and how to
reproduce it.

## Ledger

### `fork: mechanical build fixes for the github.com/lem-app/lem module`

Reason: build the imported code as one module, `github.com/lem-app/lem`, at
the repository root. No behaviour change.

| Files | Change |
|---|---|
| 107 `.go` files under `cmd/` and `internal/` (`git diff --name-only` of the commit) | Import paths: `github.com/richlegrand/bitbang-cli/internal/X` → `github.com/lem-app/lem/internal/agent/X`; `bitbang-server-go/internal/X` → `github.com/lem-app/lem/internal/control/X`. For 103 of them this is the only change. |
| `internal/agent/peer/connection.go` | The rewritten local imports are placed above `github.com/pion/webrtc/v4`, where gofmt sorts them. |
| `cmd/lem-control/main.go` | `//go:generate` directive: `-dir ../../internal/control/web/plugins -import github.com/lem-app/lem/internal/control/web/plugins`, because `web/` moved. |
| `cmd/plugingen/main.go` | The usage comment repeating that directive, updated to match. |
| `cmd/lem-control/plugins_test.go` | `webDir` → `../../internal/control/web`; the plugin import prefix passed to `GenerateImports` → `github.com/lem-app/lem/internal/control/web/plugins`. |
| `internal/control/handler/static_stamp_test.go` | The real `web/` is now `../web`, not `../../web`, from the package directory. |

Not imported files, created here: the root `go.mod` and `go.sum`, merged
from both upstream modules and written by `go mod tidy`. Consequences for
the server code: `gorilla/websocket` v1.5.3 → v1.5.4-0.20240701034025-d67f41855da4
and `golang.org/x/sys` v0.42.0 → v0.47.0 (the CLI's versions; one module,
higher version wins). `modernc.org/sqlite` becomes a direct requirement,
which it already was in the code.

### `fork: prune cmd/bitbang-metrics-dump`

| Files | Change |
|---|---|
| `cmd/bitbang-metrics-dump/main.go`, `cmd/bitbang-metrics-dump/main_test.go` | Removed. The report's vertical slice drops metrics-dump; it is a standalone command nothing imports. Its 14 tests tested only it. |

After these two commits `scripts/fork-upstream.sh status` reports 159 same,
105 modified, 2 absent: the 107 import rewrites less the two pruned files.

### `test: run the Go suite as an unprivileged user, with tmux`

Reason: the 15 tmux integration tests and `TestPrepareDirRefusesUnwritable`
skipped in the old image (no tmux; tests ran as root). Five of the tmux
tests then fail on an upstream bug (see "Known upstream bugs").

| Files | Change |
|---|---|
| `cmd/lem/share_test.go` | One line, `skipIfTmuxMangesTabs(...)`, after the tmux server starts in `TestEveryCommandTakesTheTargetLock`, `TestSweepLeavesWhatItCannotAccountFor`, `TestSweepReadsLivenessAfterTakingEachLock`, `TestSweepReapsRetainedHusk` and `TestSweepLeavesALiveShareOnTheSameServer`. The helper (new Lem file `cmd/lem/tmux_tabs_test.go`) skips only when this tmux turns a tab in format output into `_`. |

### `fix(agent): verify every outbound TLS connection (ADR-0001 #1)`

Reason: ADR-0001 defect 1. Every `InsecureSkipVerify` in the module is
gone; the new Lem package `internal/agent/tlstrust` is the one trust
decision (system store plus `LEM_CA_FILE`, see "Agent TLS trust").

| Files | Change |
|---|---|
| `internal/agent/signaling/client.go` | The listener's signaling dialer uses `tlstrust.ClientConfig()` instead of `InsecureSkipVerify: true`; an unusable `LEM_CA_FILE` fails the dial. |
| `internal/agent/client/signaling.go` | The same for the connector's dialer (`lem connect`, `lem cp`, the pair flow); the comment defending the skip is replaced. |
| `internal/agent/streamtype/http.go` | HTTPS proxy targets are verified whatever their address: `transport()` always returns `localdns.Transport()`; `skipVerify`, `SkipVerify` and `isLocalHost` (used only by them) removed; the verbose connect log no longer mentions skipping. |
| `internal/agent/streamtype/websocket.go` | `wsDialerSecure`/`wsDialerInsecure` replaced by a copy of `wsDialer` with `tlstrust.ClientConfig()` for `wss://`; the `SkipVerify` interface is no longer consulted. |
| `internal/agent/localdns/localdns.go` | `InsecureTransport` removed; `Transport()` sets `tlstrust.ClientConfig()` (or, if `LEM_CA_FILE` is unusable, a `DialTLSContext` that fails with that error). `ProbeTLS` verifies too and counts a certificate verification error as "speaks TLS", so scheme detection is unchanged. |
| `internal/agent/streamtype/https_target_test.go` | The two `SkipVerify` assertions and `TestIsLocalHost` removed with the code they tested; the self-signed-target test now says the target is detected but not trusted. |
| `internal/agent/client/e2e_harness_test.go` | `newFakeSignaling(t)` writes the relay's certificate to a temp file and sets `LEM_CA_FILE` to it, so listener and connector verify it; the comments that described the skip are updated. |
| `internal/agent/client/{cp,dial,reject,shell,tcp}_e2e_test.go` | `newFakeSignaling()` → `newFakeSignaling(t)` (8 call sites). |

### `fix(web): vendor xterm.js, drop eruda (ADR-0001 #7)`

Reason: ADR-0001 defect 7 and ADR-0003 §9.1. No runtime or device page
loads anything from a third party.

| Files | Change |
|---|---|
| `internal/agent/shellweb/static/index.html` | The jsDelivr `xterm.min.css`, `xterm.min.js` and `addon-fit.min.js` tags point at the vendored package files under `vendor/` (same versions; the package's own `lib/xterm.js`, `css/xterm.css`, `lib/addon-fit.js`, not jsDelivr's re-minified copies). |
| `internal/agent/shellweb/static/shell.js` | The load-failure message no longer blames the CDN. |
| `internal/agent/shellweb/shellweb.go` | Package comment: xterm.js is vendored, not loaded from a CDN. |
| `internal/control/web/bootstrap.html` | The `!debug` eruda loader (a jsDelivr script) removed. Nothing depends on it: it only opened a debugging panel. |
| `internal/control/web/label-sw.js` | `pagePreamble` no longer injects eruda into device pages under `!debug`; `window.__bbDebug` is still set. |

### `session: an admission hook and a stream-0 send for the host agent`

Reason: ADR-0004 §6.3 admits every SYN against the connection's grant
before any handler sees it, and ADR-0002 §9 has the host send
`session.hello` as the first stream-0 frame. The SWSP v4 framing, flow
control and resets are unchanged, so the fork's browser framing still
applies.

| Files | Change |
|---|---|
| `internal/agent/session/session.go` | New field `Admit func(syn []byte) (streamtype.StreamHandler, *Refusal)` and type `Refusal`. When `Admit` is set it decides each new stream and returns that stream's handler, or a refusal sent as the stream's reset; the dispatch on the SYN's `type` (moved unchanged into `dispatch`) is not consulted. Unset, behaviour is as upstream. |
| `internal/agent/session/control.go` | New `SendControl(payload)`: one stream-0 SYN+FIN control frame, as `ready` is sent. |

New Lem file beside them: `internal/agent/session/admit_test.go`.

### `agent: lem enroll, lem agent run, lem status; remove the retired protocol`

Reason: ADR-0002 §9 makes `connection.request` with a permit the only
connection entry and deletes the RSA identity and `encrypted_request`,
`verify_nonce_hash`, the access code, link codes and the `links` table,
pairing, and the unauthenticated device registration (ADR-0001 defect 2).
The replacement is Lem code in new packages: `internal/agent/devstate`,
`internal/agent/enroll`, `internal/agent/hostagent` and a new `cmd/lem`.
Code that no longer compiles without the removed packages went with them.

Removed, every imported file in each directory (reproduce with
`scripts/fork-upstream.sh status | grep ^absent`; 123 files):

| Directory | Files | Why |
|---|---|---|
| `cmd/lem/` (upstream `cmd/bitbang/`) | 63 of 64; `main.go` is rewritten, below | The BitBang CLI (`serve`, `connect`, `cp`, `share`, `link`, `grant`, `devices`, `update`, the console): every command used the retired listener or connector. Its tests (including the 5 tmux-locale skips and the Lem helper `tmux_tabs_test.go`) went with it. |
| `internal/agent/peer/` | 7 | `HandleRequest`/`HandleAnswer` (`SetRemoteDescription` before verification, the RSA payload, the access-code `Authorize`, the challenge-less form, `verify_nonce_hash`) and `HandlePairRequest`/`HandlePairAnswer`. Replaced by `hostagent/conn.go`, which keeps two tuning values (relay acceptance wait 8 s, 40 binding requests). |
| `internal/agent/signaling/` | 7 | The device registration and its relay protocol (`/ws/device/`, `request`, `pair_request`, `offer`/`answer`/`candidate` maps). Replaced by `hostagent/control.go` on the wire contract. |
| `internal/agent/identity/` | 2 | The RSA identity, UID and access code. Replaced by the Ed25519 device key (`devstate`). |
| `internal/agent/pairing/` | 4 | Pairing (SAS commit/reveal). |
| `internal/agent/links/`, `internal/agent/grant/` | 4, 2 | Link codes, the link table and grant specs; permits replace them (ADR-0004 §12). |
| `internal/agent/sdp/` | 2 | `ExtractFingerprint` took the first `sha-256` line; replaced by `protocol.ParseSDPFingerprint` (§5 grammar). |
| `internal/agent/icehelper/` | 2 | Conversions for the signaling maps above; the agent now uses `wire.ICEServer` and `wire.ConnectionICE`. |
| `internal/agent/client/` | 18 | The Go connector (`lem connect`, `lem cp`): the browser-side RSA payload, nonce check and pairing. Its e2e harness is the model for `hostagent/harness_test.go`. This removes `TestSession_ShellCommand_Piping`, the recorded flake (see "Baseline test results"). |
| `internal/agent/share/` | 11 | The tmux share worker; it served connections through `peer.HandleRequest` with the RSA identity and access codes. Sharing is post-alpha (PLAN decision 8). |
| `cmd/bitbangbench/` | 1 | Built on `identity`, `signaling` and `peer`. |

| Files | Change |
|---|---|
| `cmd/lem/main.go` | Rewritten as Lem code (AGPL header); no upstream line remains. It dispatches `lem enroll`, `lem agent run`, `lem status` and `lem version`. |

New Lem files: `cmd/lem/{agent,enroll,main_test}.go`. Outside the ledger:
`go.mod` and `go.sum` drop `github.com/skip2/go-qrcode`, which only the
old CLI used.

### `session: a handler's Refusal is its stream's reset; Resetter`

Reason: the host agent's stream handlers (`internal/agent/hostagent/streams.go`)
attach or dial on the stream's own goroutine, after admission, and a
refusal there must reach the browser as a fixed reset (ADR-0004 §6.3: the
uniform `not_found`, or a step-6 code with fixed text), never as
`handler_error` with the error's own text. Unchanged for handlers that
return any other error.

| Files | Change |
|---|---|
| `internal/agent/session/session.go` | `*Refusal` implements `error`; `runStream` resets a stream whose handler returned one with exactly its code and message. New interface `Resetter`, implemented by the per-stream context (`streamCtx.Reset`): fail the stream locally and send its reset, from any goroutine. |

Tests: `TestHandlerRefusalIsTheResetItNames`, `TestStreamResetFromTheHandler`
in the Lem file `internal/agent/session/admit_test.go`.

### `session: stream and queued-byte limits`

Reason: one connection could open streams without end, each admitted and
each dialling its upstream, each queueing up to its 1 MiB window (review
integration-go-1, S1). ADR-0004 §6.5 sets the limits.

| Files | Change |
|---|---|
| `internal/agent/session/session.go` | Each session has a budget (`MaxStreams` 64, `MaxQueuedBytes` 16 MiB), may share its resource's (`Session.Resource`, 128 streams, 16 MiB) and, for an app, the agent's app budget (`Session.Agent`, `AgentMaxStreams` 512, `AgentMaxQueuedBytes` 64 MiB). A SYN over a stream limit, or while the agent's app budget holds its bytes, is reset `busy` before `Admit`/dispatch. |
| `internal/agent/session/flow.go` | `enqueue` takes a frame's bytes from the session's and resource's budgets (over them: the stream is reset `busy`) and counts them in the agent's, which refuses a frame only past its hard ceiling (128 MiB) and once the stream holds its 64 KiB floor; `dequeued` and `stopNow` give them back, and `stopNow` the stream's slots. |

New Lem files: `internal/agent/session/limits.go`, `limits_test.go`
(`TestSixHundredStuckStreamsAreCapped`, `TestAgentStreamBudgetSpansSessions`,
`TestQueuedBytesAreBoundedPerSession`, `TestAppsCannotStarveTerminals`,
`TestAgentBudgetRefusesOnlyNewStreams`, `TestResourceSlotsAreReleased`,
`TestAgentHardCeilingWithAFloorPerStream`). Unset budgets (a `Session` built
without `New`) are unlimited, as upstream.
### `feat(runtime): ADR-0003 resource frames on the browser side`

Reason: ADR-0003 (one origin per resource, the hardened dashboard↔frame
channel, the worker rules) and ADR-0002 §9 (the frame owns the certificate
and PeerConnection; the dashboard holds the permit and checks the host
proof). Closes ADR-0001 defect 5 and narrows defect 6 as far as the alpha
allows (the residual is stated in `app-frame.js`). The new Lem files beside
them are `lem-config.js`, `lem-label.js`, `lem-frame.js`, `app-frame.js`,
`term.js`/`term.html`/`term.css`, `clear.js`/`clear.html` and `vendor/`
(xterm 5.5.0, byte-identical to the agent's copy).

| Files | Change |
|---|---|
| `internal/control/web/connection.js` | Rewritten as an ES module library. Kept verbatim: `StreamCredit`, `SwspChannel` (now exported). Kept with edits: `ProxyRequests` (SYN built from the frame's own resource ID; `origin` = the page's real origin (`location.origin`) on attributed unsafe methods only, none otherwise; header filter; path check; upload progress BroadcastChannel and the reconnect hook removed), `SocketBridge` (magic `/__bitbang/<type>` path deleted; `websocket` SYN carries `resource` and `headers` {cookie from the jar, origin = the page's real origin, sec-websocket-protocol}; the selected subprotocol returned; page messages shape-checked), `ContentFrame` (Lem sandbox/allow; no title, icon or location reporting), worker registration and `waitForController` (no self-reload). Deleted: the RSA proof and PIN, `TOP_ORIGIN` from the first dot, `toTop`/`fromTop`, the signaling socket, routing by target, `Reconnector`, `RelayMonitor`, `PathReporter`, TURN renewal, `IconWatcher`, `TabTitle`, banners, video streams, the benchmark, the `__bitbang` and `__bitbangConnection` globals, and the bootstrap. `BUILD` moved to `lem-config.js`. |
| `internal/control/web/label-sw.js` | `PARENT_HOST` (first dot) replaced by a spliced `CP_ORIGIN`; `/__bb/*` and `/__bitbang__/*` reserved (network only); top-level `document` navigations left to the browser's own network fetch instead of `respondWith(fetch(req))` (Chromium re-sends a worker's fetch of a navigation with `Sec-Fetch-Dest: empty`, so the server could not recognise it as top-level); activation unregisters a worker whose scope is not `/`; unattributed frame navigations are GET only, without cookies or `Origin`, and their `Set-Cookie` dropped (upstream sent the jar's cookies); a same-origin referrer is forwarded as `Referer`; session-cookie sweep on the frame's `started` (after a valid init) instead of on the `/__bb/start` navigation; `wipe` message; cross-origin `Location` → "open in a new tab" page, upstream-literal `Location` → path; CSP kept except `frame-ancestors`, which becomes `'self' <CP_ORIGIN>`, with the shim admitted by nonce or by hash plus exact URLs; `Origin-Agent-Cluster: ?1` on documents; `config` message, device UI file cache (`deviceUIFile`, `UI_FILE`, `RUNTIME`, `isOurs`) and the `ui` build in `connection_state` removed. |
| `internal/control/web/ws-shim.js` | Listener checks `event.origin === location.origin` as well as the source (ADR-0003 App. B); cookies no longer fetched or sent by the shim; subprotocols forwarded and `protocol` reports the selected one; Blob sends supported, in order. |
| `internal/control/web/device-shim.js` | `bb-open` and `bb-location` deleted (no frame message opens a URL or reports a location); same-origin new-tab links and popups open in the frame; cross-origin links retargeted to `_blank` with `noopener noreferrer`. Cookie mirror, sync-XHR and worker-registration parts unchanged. |
| `internal/control/web/runtime-common.js` | Fragment grammar (`parseFragment`, `parseUrlFlags`, `splitDeviceURL`, `targetPrefix`), `extractDTLSFingerprint` and `CandidateQueue` removed; only `UPLOAD_CREDIT` remains. |
| `internal/control/web/label-start.html` | Bitba.ng's connection UI removed; loads `runtime-common.js` then the module `app-frame.js`. |

`bootstrap.js`, `bootstrap.html` and `sw.js` (bitba.ng's top page and the
retired shared worker) are unchanged: the dashboard (`web/dashboard`)
replaces them, and they stay prune candidates.

### `lem-control: mount the control core beside the upstream handlers`

Reason: serve Lem's control core (`internal/cp`: OIDC sign-in, sessions,
tenants, enrollment) from the same binary, under `/auth/` and `/v1/`. No
upstream behaviour changes: with no `LEM_*` variable set the core is not
mounted and the binary is the upstream server; label hosts are still routed
before the mux, so they never reach the core.

| Files | Change |
|---|---|
| `cmd/lem-control/main.go` | After the `/` static route, one call to `mountControlCore(mux, logger)` (exit 1 on error) and a deferred close. The function lives in the new Lem file `cmd/lem-control/core.go`. |

### `cp: the live control plane; lem-control serves only the core`

Reason: the control plane's live side (agent control channel, browser
signaling, connections, operations, TURN, serving; `internal/cp/live`,
`internal/cp/serve`, `internal/cp/turn`) replaces BitBang's signaling
server. The core is no longer optional (control-core review 2).

| Files | Change |
|---|---|
| `cmd/lem-control/main.go` | Replaced by a Lem main: load the `LEM_*` configuration (refuse to start without it), open the core, serve with 1 MB header limits, structured logs without queries, graceful shutdown. Nothing of the upstream main remains. |
| `cmd/lem-control/plugins_gen.go`, `cmd/lem-control/plugins_test.go` | Removed with the plugin host. |

### `fork: retire the upstream control-plane surface`

Reason: ADR-0001 defect 2 (unauthenticated device registration and
listener eviction), defect 3 (24 h TURN credentials for any connector,
the no-op rate limiter) and the review-1/2 notes on the upstream surface
left on the control-plane origin. Nothing imports these after the new
`lem-control` main; they are deleted with their tests rather than
disabled.

| Files | Change |
|---|---|
| `internal/control/handler/` (all, with tests) | Removed: `/ws/device`, `/ws/client`, `/ws/pair`, `/status`, `/install`, `/setup/`, `/firmware/`, the static SPA and label handlers. Label hosts are served by `internal/cp/serve`. |
| `internal/control/identity/`, `internal/control/metrics/`, `internal/control/pairing/`, `internal/control/plugin/`, `internal/control/ratelimit/`, `internal/control/registry/`, `internal/control/releases/`, `internal/control/turn/`, `internal/control/wire/` (all, with tests) | Removed with the handlers that used them. `internal/cp/ratelimit` and `internal/cp/turn` replace the no-op limiter and the 24 h credentials. |
| `cmd/plugingen/main.go` | Removed with the plugin host. |
| `internal/control/web/bootstrap.html`, `internal/control/web/bootstrap.js`, `internal/control/web/sw.js`, `internal/control/web/favicon.png` | Removed: bitba.ng's top page, its shared worker and BitBang's logo. The dashboard (`web/dashboard`) replaces them. |

### `fork: prune the agent packages the host agent no longer reaches`

Reason: integration of the host agent with the resource side
(`integration/alpha-slice`). `cmd/lem` reaches the fork only through
`session` (SWSP, flow control), `protocol` (framing), `streamtype`'s
`ShellHandler` (the terminal attach adapter), `bytestream`, `auth` (the
empty PIN) and `tlstrust`. Agent-transport review 1 (N6) listed the
packages left for integration; the app stream handlers of
`hostagent/streams.go` replace the fork's proxy, which ADR-0004 §4.2
deletes, so its handlers and their only dependencies went too. Nothing
is disabled: the files are deleted with their tests. Reproduce with
`scripts/fork-upstream.sh status | grep ^absent`.

| Files | Why |
|---|---|
| `internal/agent/capbar/`, `fileshare/`, `proxyweb/`, `shellweb/` (with its vendored xterm.js; `third_party/vendored.sha256` and `THIRD_PARTY_NOTICES.md` §3 updated), `videohelper/` | BitBang device pages and features outside the alpha slice (ADR-0003 §9.1: not carried); no importer since the old `cmd/lem` went. |
| `internal/agent/bbhome/`, `framequeue/`, `turnlog/` | No importer. |
| `internal/agent/peerset/` | No importer. Its `TestDeadlineDoneBeatsExpiry` armed a 1 ms timer and failed under load (ADR-0004 notes F13); it goes with the package. |
| `internal/agent/streamtype/http.go`, `http_local.go`, `websocket.go`, `tcp.go`, `file.go` and their tests (`http_test.go`, `http_body_length_test.go`, `http_flow_test.go`, `https_target_test.go`, `redirect_pin_test.go`, `tls_verify_test.go`, `websocket_test.go`, `xff_test.go`, `tcp_test.go`, `tcp_allow_test.go`) | The fork's proxy, WebSocket bridge, TCP forward and file transfer: dynamic targets, probes and redirect following (ADR-0004 §4.2 deletes them; ADR-0001 defect 4). Replaced by `hostagent/streams.go` over `resources` (`loopback.Upstream`). `shell.go`, `streamtype.go` and the shell tests stay. |
| `internal/agent/localdns/`, `tcpforward/`, `allowlist/` | Used only by those handlers. `localdns` was the mDNS resolver (ADR-0004 T23: none in the agent). |
| `tests/e2e/` (all) | Upstream's Python Playwright suite. It targeted the hosted `test.bitba.ng` and the retired device pages; the Lem harness (`e2e/`) replaces it. |

Not an imported file, removed too: `tests/__init__.py`, a stray Lem
package marker beside the suite.

### `cp: the sign-up allowlist and lem-control admin (ADR-0006 R-2)`

Reason: the operator's commands on the control-plane host (the sign-up
allowlist, `disallow`, and the restore steps of ADR-0006 §9.1) run as
`lem-control admin <command>`, from the same binary and configuration as
the server, with no network admin API. The commands live in the Lem
package `internal/cp/admin`.

| Files | Change |
|---|---|
| `cmd/lem-control/main.go` | `main` runs `admin.Main` and exits with its code when the first argument is `admin`; the package comment says so. The server path is unchanged. |

### `feat(installer): lem install, update and uninstall (ADR-0005 core)`

Reason: ADR-0005 §6 to §8 and §12. `cmd/lem/main.go` is on the
`scripts/fork-upstream.sh map` list (upstream `cmd/bitbang/main.go`),
although no upstream line remains in it since `agent: lem enroll, lem
agent run, lem status`.

| Files | Change |
|---|---|
| `cmd/lem/main.go` | Dispatches `lem install`, `lem update` and `lem uninstall` (through `runWith`, so tests inject the installer's dependencies) and `lem version [--keys \| --formats]`; a `commit` variable beside `version` for `-ldflags -X main.commit=SHA`; the usage text. |

New Lem files: `cmd/lem/install.go`, `cmd/lem/install_test.go`, and the
packages `internal/release` and `internal/install`. The upstream name
`cmd/lem/update.go` is deliberately not reused (it would read as a
modified import). Outside the ledger: `go.mod` lists `golang.org/x/crypto`
(BLAKE2b) as a direct requirement; it was already an indirect one at the
same version.

### `feat(release): lem-control version, and the release pipeline (ADR-0005 §4.2)`

Reason: ADR-0005 §4.2 and §12: the control-plane tarball ships (Q7, the
owner's answer of 2026-11-28), and `lem-control version` prints the version
and commit the release build sets with `-ldflags -X`. `cmd/lem-control/main.go`
is on the `scripts/fork-upstream.sh map` list, although nothing of the
upstream main remains in it (`cp: the live control plane`).

| Files | Change |
|---|---|
| `cmd/lem-control/main.go` | `main` first hands `os.Args[1:]` to `printVersion` (`lem-control version`) and returns if it printed; nothing else changes. |
| `cmd/lem/main.go` | The usage text and doc comment name `lem update [--from DIR \| --version vX.Y.Z]`: without `--from`, `lem update` fetches the release itself (review installer-release-1; `internal/install/fetch.go`). |

New Lem files: `cmd/lem-control/version.go` (the `version` and `commit`
variables, `printVersion`) and its test, `install.sh`, `internal/release/
publish.go`, `internal/release/cmd/lem-release`, `scripts/release*`,
`docker/release*.Dockerfile`, `docker/installer-test.Dockerfile`,
`e2e/installer/`. No other imported file changes.

### `feat(install): the hosted service is the default control plane`

Reason: owner decision before v0.1.0 (ADR-0005 Q6, revised): without `--cp`,
`lem enroll` and `lem install` enrol to `https://app.lem.gg`. This entry was
missing from that change (merged in acc84c9) and is added with the
one-command install that follows it.

| Files | Change |
|---|---|
| `cmd/lem/main.go` | The usage text and doc comment: `lem enroll [--cp …]`, `lem install … [--cp ORIGIN [--ca-file F]] … \| --no-enroll`, and the line that without `--cp` the hosted service is used. |

No other imported file changes; the one-command install (`cmd/lem/consent_terminal.go`, new)
changes none.

### `fix(agent): a revoked agent with an attached terminal exits (owner's checks F8, F9)`

Reason: on the owner's Mac (2026-12-01, F8) a revoked agent with an attached terminal never
exited: after `OnReset` cancelled the output pump nothing read the PTY master, macOS's exit of
the `tmux attach` child waited for its terminal output to drain, and `waitAndFinish` closes the
master only after that exit. F9: on revocation the agent boots its own launchd job out.

| Files | Change |
|---|---|
| `internal/agent/streamtype/shell.go` | `shellSession` keeps the PTY master as `terminal`; `drainTerminal` reads it to nowhere, once, until it ends. `OnReset` and `Close` call it before they signal the process. It stops at its first read after the child is reaped (`done`), so it does not keep reading for a descendant still writing to the terminal; one that holds the slave silently holds it in a read, as it held the cancelled pump before. Pipe mode is unchanged. |
| `cmd/lem/main.go` | `agent run`: when `runAgent` returns `exitRevoked`, `stopRevokedJob` runs (`cmd/lem/agent.go`: on macOS under launchd as `gg.lem.agent`, with the revoked record on disk, it marks that Lem stopped itself and boots the job out; nothing elsewhere). |

### `feat(cp): each machine's agent version, and the release the control plane is`

Reason: the dashboard shows each machine's agent version and whether a newer release exists
(ADR-0005 implementation notes, T). The control plane's own release version is that newer
release, so `main` hands its build version to the core. `cmd/lem-control/main.go` is on the
`scripts/fork-upstream.sh map` list, although nothing of the upstream main remains in it.

| Files | Change |
|---|---|
| `cmd/lem-control/main.go` | `server.Open` gets `server.Options{Version: version}` (the `-X main.version` of `cmd/lem-control/version.go`); nothing else changes. |

No other imported file changes.

### `refactor: move internal/agent to internal/engine (Lem Engine rename, part A)`

Reason: the software Lem runs on each machine is renamed Lem Engine (owner decision,
2026-12-03; the glossary in `docs/reorientation/PLAN.md`). `scripts/fork-upstream.sh` now maps
bitbang-cli's `internal/X` to `internal/engine/X`, and `third_party/bitbang/imported-paths.txt`
is regenerated from it. **The entries above name paths as they were when written:** read
`internal/agent/X` as `internal/engine/X`, and `internal/agent/hostagent` as
`internal/engine/host`.

| Files | Change |
|---|---|
| `internal/engine/session/{access_test,control,flow,flow_test,session,session_test,video}.go`, `internal/engine/streamtype/shell.go`, `cmd/lem/main.go` | Import paths `github.com/lem-app/lem/internal/agent/X` → `github.com/lem-app/lem/internal/engine/X` (`git diff -M` of the commit). Nothing else. |
| `internal/engine/auth/`, `bytestream/`, `protocol/` and the other `streamtype/` files | Moved with the directory; content unchanged (`status` still reports them `same`). |

### `refactor: rename agent identifiers and comments to engine (Lem Engine rename, part A)`

Reason: the same rename. The rule for imported files: rename only what Lem wrote in them (the
identifiers Lem added and Lem's own comments); upstream-authored identifiers and comments are
left alone, so upstream diffs stay readable. Every line below was Lem's (`scripts/fork-upstream.sh
diff` shows each as an addition). No behaviour change.

| Files | Change |
|---|---|
| `internal/engine/session/session.go` | Lem's field `Session.Agent` → `Session.Engine` (gofmt realigns the field block); its comment names `EngineMaxStreams`, `EngineMaxQueuedBytes` (renamed in the Lem file `limits.go`); `runStream`'s `budgets{… engine: s.Engine}`. |
| `internal/engine/session/flow.go` | One Lem comment: "the engine's queued-bytes budgets". |
| `cmd/lem/main.go` | `runAgent` → `runEngine`; the doc comment and two comments say "engine". |
| `cmd/lem-control/main.go` | Two comments: "the engine control channel", "engines get 4000". |
| `internal/control/web/connection.js` | Lem's comments on the Origin rule and hop-by-hop headers (lines 170, 582, 587, 875): "the engine". |
| `internal/control/web/label-sw.js` | Lem's comments on the Origin rule and `Referer` (lines 18, 1090): "the engine". |

### `CLI: lem engine run, lem-engine.service and gg.lem.engine (part B)`

Reason: the same rename, on the names a machine carries (ADR-0005, ADR-0008, "Upgrading to
v0.1.4" in `docs/operations/upgrade.md`). A clean break for people: the usage and the help name
only `lem engine run`. The one exception is a hidden alias for the pre-v0.1.4 unit, which runs
`current/lem` with the old command word and can start the new binary while a machine is being
moved (review of the rename, S1; ADR-0005 §6.9).

| Files | Change |
|---|---|
| `cmd/lem/main.go` | Lem's dispatch `case "agent"` → `case "engine"` (`lem engine run`); the usage text and the doc comment say `lem engine run`. The engine's start and its revoked-job stop move into `engineRun`, and a `case legacyCommand` runs `legacyEngineRun` (`cmd/lem/legacy.go`, Lem's own, not imported: one log line, then the engine). Delete the case with `legacy.go` after v0.2. |

### `cp: the read-only admin dashboard on its own socket (ADR-0012)`

Reason: the operator's admin dashboard is served by lem-control on a Unix socket when
`control.json` has `admin` (ADR-0012 §2.1). `cmd/lem-control/main.go` is on the map list, although
nothing of the upstream main remains in it.

| Files | Change |
|---|---|
| `cmd/lem-control/main.go` | `run` notes the start time, calls `startAdmin` (the Lem file `cmd/lem-control/admin_dashboard.go`) after `server.Open` and `core.Run`, and defers its shutdown with `shutdownGrace`. `startAdmin` returns no error: a dashboard that cannot start is logged and left off, so it never stops the public service. Nothing else changes; without `admin` in the configuration `startAdmin` does nothing. |

No other imported file changes.

### `Lem Engine: an attachment's PTY starts raw, so an early ^C is input`

Reason: the sharing harness (#193, bug 3) saw an attachment end in its first moments. The handler
started `tmux attach-session` on a PTY in the default cooked mode, and tmux's client makes its
terminal raw only once it runs. A ^C, ^Z, ^\ or ^D that arrived before then was the line
discipline's SIGINT, SIGTSTP, SIGQUIT or end of file to the client (the engine logged
`signal=interrupt`): an owner's reconnecting tab with a key held, or a grantee's first keys.

| Files | Change |
|---|---|
| `internal/engine/streamtype/shell.go` | A `RawPTY` field: when set, PTY mode puts the terminal side of a Unix PTY in raw mode (`term.MakeRaw` on the slave) before the command starts; a failure is the stream's error, like a failed resize. ConPTY is left as it is. Unset, nothing changes: Lem sets it for tmux's attach client only (`provider.AttachCommand.Raw`, from the tmux provider, through `attach.open`), which sets its own terminal modes, so a plain shell keeps its cooked PTY. Test: `TestEarlyControlKeysAreInput` (`internal/engine/resources/internal/tmux`), which starts the client half a second late and sends 0x03 0x1a 0x1c 0x04 at once, and fails without it every time on tmux 3.3 and later (before 3.3, which discards its terminal's unread input as it starts, Lem holds the input until the client's first output, `provider.AttachCommand.HoldInput`, so there the keys never reach a cooked PTY and the hold is what the test needs). A cost, accepted: output post-processing is off from the start too, so what the client prints before it sets up the terminal, or after it restores it (a startup error such as `can't find session`, or `[exited]`), has bare line feeds with no carriage return, and a line of more than one may show stair-stepped. |

### `engine: sharing apps (ADR-0013), the engine's part`

Reason: a guest of a shared app must never take the owner's whole app or engine stream budget
(ADR-0013 §8, SA-06). A guest's app streams count in guest budgets besides the owner's ones.

| Files | Change |
|---|---|
| `internal/engine/session/session.go` | New field `Session.Guest []*Budget`, with its comment, after Lem's `Resource` and `Engine` (gofmt realigns the `budget` line under it), set by the host on a guest's app connection (all guests of the engine, of the app, and this guest on it: `session.NewGuest*Budget` in the Lem file `limits.go`); `handleStreamFrame`'s `budgets{…, guest: s.Guest}`. Unset (the owner, a terminal), behaviour is as before. Tests: `internal/engine/session/guest_test.go`. |

No other imported file changes.

### `Own tabs: runtime frame admission (off by default)`

Reason: ADR-0014 §3.2. Where the control plane's own-tab switch is on, an app's tab shell,
`https://t<own core>.<suffix>[:port]`, frames the app's connection frame, so the documents the
label worker builds must let it be their ancestor too, besides the dashboard. Off (the default),
they are byte for byte as before.

| Files | Change |
|---|---|
| `internal/control/web/label-sw.js` | New constants after `CP_ORIGIN`: `OWN_TAB` and `ORIGIN_SUFFIX` (placeholders the control plane splices, `__LEM_OWN_TAB__` and `__LEM_ORIGIN_SUFFIX__`), `TAB_ORIGIN` (the worker's own host with its `a` swapped for `t`, only for an `a<core>` host under the suffix on https with `OWN_TAB` exactly `on`; else null) and `FRAME_ANCESTORS` (`frame-ancestors 'self' <dashboard>`, plus `TAB_ORIGIN` when set). `reframe` returns `[FRAME_ANCESTORS]` and `newTabPage`'s CSP is `default-src 'none'; ${FRAME_ANCESTORS}`, where both had the same text with the dashboard alone; one comment line in `reframe`'s doc. Tests: `label-sw.test.mjs` (own tabs off and on), `web/tests-runtime` OT-21b and OT-21d, mutations `sw-tab-ancestor-own` and `sw-tab-switch`. |

No other imported file changes.

### `Apps: a late worker claim still shows the app, and a pane that shows nothing says so`

Reason: the field report of 2026-12-08 (`docs/adr/0003-implementation-notes.md` I). On a first
visit to an app's origin the connection frame is controlled only by a claim; `waitForController`
gave up 3 s after the session opened, the content frame was never made, and the dashboard said
connected over a blank pane for good.

| Files | Change |
|---|---|
| `internal/control/web/connection.js` | `waitForController(claim)` has no deadline and resolves (with nothing) once the page is controlled: it calls the caller's `claim` at once and every `CLAIM_AGAIN_MS` (2 s), and polls `navigator.serviceWorker.controller` every `CONTROLLER_POLL_MS` (250 ms) besides listening for `controllerchange`. Its comment says why; the header's list of kept pieces says "no deadline". Before, `waitForController(timeoutMs = 3000)` resolved `false` after 3 s. Its one caller is Lem's `app-frame.js`. Tests: `web/tests-runtime` FL-01, mutation `frame-controller-deadline`. |

No other imported file changes.

### `No STUN is loud: lem-control stun-probe`

Reason: a deployment whose `LEM_TURN_HOST` did not resolve looked healthy everywhere, and no
terminal or app could connect: the relay is also the only STUN server. `lem-up` and the
self-check now ask the control image to send one STUN binding request from the CP's host.

| Files | Change |
|---|---|
| `cmd/lem-control/main.go` | `main` runs `stunprobe.Main` (the Lem package `internal/cp/stunprobe`) and exits with its code when the first argument is `stun-probe`, before the server path, which is unchanged; the package comment says so. Tests: `internal/cp/stunprobe`. |

No other imported file changes.

### `Staging pipeline: lem-control schema`

Reason: `docs/operations/staging.md`. Before it switches images, `deploy/bin/lem-deploy.sh` asks
the new image which database migration it holds (`lem-control schema`), to tell whether the switch
may migrate the database and so whether a failed one can be swapped back. `cmd/lem-control/main.go`
is on the `scripts/fork-upstream.sh map` list, although nothing of the upstream main remains in it
(`cp: the live control plane`).

| Files | Change |
|---|---|
| `cmd/lem-control/main.go` | `main` also hands `os.Args[1:]` to `printSchema` (`lem-control schema`, in the Lem file `cmd/lem-control/version.go`), after `printVersion`, and returns if either printed; the package comment names the command. The server path is unchanged. |

No other imported file changes.

## Prune candidates (kept for now)

Product surface the BitBang report (§8) or ADR-0002/0004 says Lem does not
carry, but which is wired into `cmd/lem` or `cmd/lem-control`, so removing
it needs logic changes. Remove each with the change that replaces it, and
list the removal above.

Engine side (everything else listed here before is removed; see the two
ledger entries above):

- `internal/engine/auth` (the SWSP PIN) — the session still calls it; the
  engine passes no PIN.

Control-plane side: none left. Everything listed here before was removed by
`fork: retire the upstream control-plane surface`.

## Existing gates

`scripts/check-license-headers.sh` (the `license-headers` job in `ci.yml`)
requires an AGPL SPDX header in every tracked `.py`/`.ts`/`.tsx`/`.js`/`.jsx`/`.go`
file. Two explicit lists are exempt, neither by directory, so a new Lem
file anywhere still needs the header:

- imported MIT files: exactly the paths `scripts/fork-upstream.sh map`
  prints;
- vendored third-party files: exactly the paths in
  `third_party/vendored.sha256`, and only while each still matches its
  hash. A mismatch (an edited vendored file) fails the gate.

## Engine TLS trust

Every outbound TLS connection the engine makes (signaling as listener or
connector, HTTPS/WSS proxy targets) verifies the peer's chain and host
name. There is no option that turns this off. Trust is the system store
plus, when set, `LEM_CA_FILE`: a PEM file of extra CA certificates, for a
self-hosted control plane with a private CA or a home device with a
self-signed certificate (`internal/engine/tlstrust`). When `LEM_CA_FILE` is
unset, `$XDG_CONFIG_HOME/lem/ca.pem` (which `lem install --ca-file`
places) is used if it exists (ADR-0005 §12). If the file in use is
unreadable or holds no certificate, connections fail with that error
instead of falling back to the system store. The signaling dialers
read it on every dial; the proxy's shared transport reads it once per
process. Go's own `SSL_CERT_FILE`/`SSL_CERT_DIR` still work, but replace
the system store rather than add to it. The e2e harness gives its engines
the run's CA through `LEM_CA_FILE` and leaves `agent-untrusted` and the
connector's second attempt without it.

## Known upstream bugs (found here, not fixed)

- **tmux share code needs a UTF-8 locale.** tmux 3.3a (Debian 12's)
  prints tab characters in `-F`/`display-message -p` output as `_` when
  its client has no UTF-8 locale (`LANG`/`LC_*` unset or not UTF-8, no
  `-u`, `TMUX` unset). `cmd/lem/share.go` (`paneListFormat`, `findPane`)
  and `internal/agent/share/tmux.go` (`Discover`) split that output on
  tabs, so in such an environment (the `scripts/go-test.sh` container; a
  bare systemd unit or cron job) every share looks gone, and the sweep
  deletes a live share's credentials. Five `cmd/lem` tests catch it and
  skip, one by one, when tmux mangles tabs; with `LC_ALL=C.UTF-8` all five
  pass (checked 2026-11-28). `TestDiscoverAgainstRealTmux` passes either
  way only because it sets `TMUX=""`, which tmux takes as "inside tmux,
  assume UTF-8". The fix (pass `-u`, or a separator tmux leaves alone)
  belongs with the code that replaces `share` (ADR-0004 §4.1). Lem's
  terminal provider (`internal/engine/resources/internal/tmux`, a new Lem package)
  does both, and `TestObserveFormatSurvivesNoLocale` checks it.
  It imports `internal/engine/streamtype.ShellHandler` unmodified; no
  imported file is changed by it.
  *Since `agent: lem enroll, lem agent run, lem status; remove the retired
  protocol` the affected `share` code and its five skipping tests are gone.*

## Baseline test results

`scripts/go-test.sh` builds the module in Docker and runs `go build`,
`go vet` and `go test -count=1 ./...` with no route out of the container.
At `fork: prune cmd/bitbang-metrics-dump`: **566 pass, 0 fail, 18 skip**
(top-level tests; 32 packages with tests, 9 without). Before the prune it
was 580 / 0 / 18, the same tests with the same outcomes as the P1-A spike's
unmodified upstream runs (CLI 477 / 17, server 103 / 1). The 14 tests
removed with metrics-dump account for the difference.

The 18 skips: 15 tmux integration tests (no tmux in the image),
`TestPrepareDirRefusesUnwritable` (the tests run as root, and root writes
through any mode), `TestIntegration_RealServer_Connect` (needs
`BITBANG_TEST_SERVER`, never set here) and
`TestEveryPluginComesUpAgainstTheRealWeb` (no plugins at the pin). The
tmux-backed share code is therefore untested here; installing tmux in the
image would change the baseline and is left to the hardening work.

**Since `test: run the Go suite as an unprivileged user, with tmux`** the
image has tmux 3.3a and the tests run as uid 10001. At the end of the
first hardening batch (`fix/hardening-1`): **636 pass, 0 fail, 7 skip**
(top-level tests, internal/protocol included). Of the 16 tests that used
to skip for tmux or root, 11 now run and pass and 5 skip on the tmux
locale bug above, each individually. The other two skips are unchanged
(`TestIntegration_RealServer_Connect`,
`TestEveryPluginComesUpAgainstTheRealWeb`). The batch added 8 TLS tests
and removed `TestIsLocalHost`.

The pion in-process e2e tests in `internal/agent/client` need a
non-loopback interface: they pass on an `--internal` Docker network and time
out (~15 s each) under `--network none`. That is expected.

**Known flake, inherited from upstream.** `TestSession_ShellCommand_Piping`
(`internal/agent/client`) failed once in a full-suite run and once in 30
isolated repeats, logging `No bidirectional-verify nonce for e2e-client-1 —
closing`; it then passed 300 repeats, as did 330 repeats of the unmodified
upstream test image. The cause is in unchanged code:
`internal/agent/peer/connection.go` `HandleAnswer` calls
`SetRemoteDescription` before it decrypts the answer and stores the nonce,
so on a fast loopback DTLS can open the data channel first, and
`handleRequestOnOpen` closes the connection fail-closed. ADR-0002 already
reorders this path; until then a red `go` job on this test is this race,
not a regression.

Confirmed 2026-11-28 by widening the window (an experiment, not
committed): a 3 s sleep right after `SetRemoteDescription` makes the test
fail 3 runs out of 3 with that exact log line, each after `Connection
connected ... via DIRECT in 1.01s (local=host remote=prflx)`. While
`HandleAnswer` runs, the listener's signaling loop is blocked, so the
connector's trickled candidates wait behind it; ICE still completes on a
peer-reflexive candidate learned from the connector's own checks, and
DTLS and SCTP follow. A 500 ms sleep did not reproduce it (3 of 3
passed): the prflx path takes about a second. That confirms the
mechanism; it does not show what stretches `HandleAnswer` (normally
milliseconds) far enough in the real flake, presumably CPU contention in a
parallel full-suite run.

**Since `agent: lem enroll, lem agent run, lem status; remove the retired
protocol`** (`feat/agent-transport`, merged with trunk's control core):
**488 pass, 0 fail, 1 skip** (top-level tests of `go test ./...`; the skip
is `TestEveryPluginComesUpAgainstTheRealWeb`). The removed packages took
their tests, the tmux-locale skips and `TestIntegration_RealServer_Connect`
with them; the engine's 69 new tests replace them, and run under `-race`
too. The flake above is gone with its cause: the host now runs
`AcceptAnswer` before `SetRemoteDescription`, and a session exists only
after the post-DTLS certificate check, so no data-channel event can find
the verification state missing. Checked 2026-11-28 under `-race`: the
handshake tests `TestConnectTerminalEndToEnd` and
`TestStreamBeforeCertificateCheckIsNotAdmitted` passed 300 repeats each,
`TestHandshakeOrderingSurvivesAStallAfterSetRemote` (the 3 s stall right
after `SetRemoteDescription` that made upstream fail 3 of 3) passed 20 of
20, and the whole `internal/agent/hostagent` package passed 10 further
repeats without `-race`, alongside a parallel run of the same package.
