# The BitBang fork: upstream tracking and patch ledger

Lem's Go agent (`cmd/lem`, `internal/agent/`), control plane (`cmd/lem-control`,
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
scripts/fork-upstream.sh diff internal/agent/peer/connection.go   # one file vs upstream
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
and should not pass review. The set of files `status` reports as modified or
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

## Prune candidates (kept for now)

Product surface the BitBang report (§8) or ADR-0002/0004 says Lem does not
carry, but which is wired into `cmd/lem` or `cmd/lem-control`, so removing
it needs logic changes. Remove each with the change that replaces it, and
list the removal above.

Agent side:

- `internal/agent/links`, `internal/agent/grant` — replaced by permits
  (ADR-0002, ADR-0004 §12).
- `internal/agent/pairing`, and the pairing paths in `internal/agent/peer`
  and `cmd/lem` — ADR-0002 deletes pairing.
- `internal/agent/share` (tmux share workers) — Lem's tmux provider borrows
  patterns only (ADR-0004 §4.1).
- `internal/agent/localdns` (mDNS) — not carried (ADR-0004 §4.2, T23).
- `internal/agent/capbar`, `internal/agent/videohelper`,
  `internal/agent/proxyweb`, `internal/agent/fileshare`,
  `internal/agent/shellweb` — BitBang device pages and features outside the
  alpha slice. `shellweb` now serves a vendored xterm.js (ADR-0001 defect
  7); ADR-0003 §9.1 moves xterm into the runtime bundle.
- `cmd/lem` itself: 7.4k lines of `bitbang` CLI wiring (`serve`, `connect`,
  `cp`, `share`, `link`, `grant`, `devices`); to be replaced by a thin agent
  main. `internal/agent/client` (the Go connector) goes with `connect`/`cp`
  unless Lem keeps a CLI connector.
- `cmd/bitbangbench` — a standalone throughput benchmark, not shipped by
  upstream's release workflow. Separable today, but possibly useful for
  measuring the hardened transport; kept on doubt.
- `tests/e2e` — upstream's Playwright suite. It defaults to the hosted
  `test.bitba.ng` (`BITBANG_TEST_SERVER`), so it must be re-pointed at the
  Lem harness or replaced by it before anything runs it. Not run by
  `scripts/go-test.sh`, nor by the Lem harness (`e2e/`, `scripts/e2e.sh`),
  which leaves these files untouched.

Control-plane side:

- `internal/control/pairing` and `/ws/pair`; `internal/control/plugin`,
  `cmd/plugingen`, `cmd/lem-control/plugins_gen.go` (the plugin host is
  empty at the pin); `internal/control/releases` (GitHub release polling);
  the `/setup/` and `/firmware/` handlers.
- `internal/control/web/sw.js` (the retired shared worker),
  `internal/control/web/bootstrap.html` (bitba.ng's top page) and
  `internal/control/web/favicon.png` (BitBang's logo).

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

## Agent TLS trust

Every outbound TLS connection the agent makes (signaling as listener or
connector, HTTPS/WSS proxy targets) verifies the peer's chain and host
name. There is no option that turns this off. Trust is the system store
plus, when set, `LEM_CA_FILE`: a PEM file of extra CA certificates, for a
self-hosted control plane with a private CA or a home device with a
self-signed certificate (`internal/agent/tlstrust`). If `LEM_CA_FILE` is
set but unreadable or holds no certificate, connections fail with that
error instead of falling back to the system store. The signaling dialers
read it on every dial; the proxy's shared transport reads it once per
process. Go's own `SSL_CERT_FILE`/`SSL_CERT_DIR` still work, but replace
the system store rather than add to it. The e2e harness gives its agents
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
  terminal provider (`internal/agent/resources/internal/tmux`, a new Lem package)
  does both, and `TestObserveFormatSurvivesNoLocale` checks it.
  It imports `internal/agent/streamtype.ShellHandler` unmodified; no
  imported file is changed by it.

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
