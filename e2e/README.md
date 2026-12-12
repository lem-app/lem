# End-to-end harness

The merge gate of [`docs/reorientation/PLAN.md`](../docs/reorientation/PLAN.md): the
real control plane and engines, built from this checkout, on a self-contained
Docker network, with machines enrolled through the real flow.

```bash
scripts/e2e.sh                                          # everything (six lanes, short run); non-zero on any failure
E2E_FULL=1 scripts/e2e.sh                               # the full run, as on pushes to the trunk
E2E_LANES="chromium probe" scripts/e2e.sh               # some lanes
E2E_LANES="chromium:2/4 probe:1/3" scripts/e2e.sh       # shards (lane:i/n), each its own topology:
                                                        # Playwright's shard of the browser suite and a
                                                        # share of the probe's tests (every test in one
                                                        # shard); the first Chromium shard does the revoke
E2E_PHASES="enroll browsers" E2E_PROJECTS=chromium scripts/e2e.sh   # one topology: some phases, one browser
PW_ARGS="-g O-12" E2E_PHASES="enroll browsers" E2E_PROJECTS=chromium scripts/e2e.sh   # PW_ARGS: browsers phase only
E2E_PHASES="probe" scripts/e2e.sh -test.run 'TestTerminals'         # extra arguments go to the probe
E2E_CONTROL_CONFIG=control-ttl1m.json LEM_E2E_TURN_MEASURE=1 E2E_PHASES="probe" \
  scripts/e2e.sh -test.run TestTURNExpiry                           # 1-minute TURN credentials (H3)
LEM_E2E_TURN_ABANDON=1 E2E_PHASES="probe" \
  scripts/e2e.sh -test.run TestRelayAbandoned                       # abandoned allocations (H2), ~15 min
```

coturn's image comes from the pin file [`deploy/pins.env`](../deploy/pins.env), which
`scripts/e2e.sh` reads and the deployment bundle will read too (ADR-0006 §3.7).

The script builds the images once (the only step with network access), then
runs the **lanes** at once, each on its own topology with its own project name
(`lem-e2e-<checkout id>-<random>-<lane>`) and free `172.30.x.0/24`, so lanes and
checkouts never meet. The images are the checkout's own
(`lem-e2e/<name>:dev-<checkout id>`, see [Disk](#disk)). Their IDs are taken
from the build's own metadata, and before `up`, before every phase and on each
phase's runner the run checks that each tag still names that ID and that every
container runs it; if not, it stops with `IMAGE MOVED` rather than let compose
recreate the topology from other images. Each lane starts its topology, checks
containment, runs its phases in order, copies its logs to `e2e/out/<lane>/`
(or `$E2E_OUT/<lane>/`; its output is `<lane>.log` beside it) and tears down
its containers, network and volumes, whatever happened.

**The output directory** is emptied before a run only if these scripts made
it: it must resolve (symlinks too) to a path strictly inside the checkout or
a temporary directory (`/tmp`, `$TMPDIR`, `$RUNNER_TEMP`) that is not the
checkout, `$HOME` or a parent of either, and it must carry the marker
`.lem-harness-out`, which the scripts write into the output directory itself
(not into parents they create). Deletion stays on one file system. An
existing directory without the marker is refused, never deleted (an empty
one is adopted). The one exception is the default directory (`e2e/out/`,
`web/tests-runtime/out/`) left by a harness from before the marker: it is
renamed to `out.old-<timestamp>/` beside it (gitignored), said in one line,
and never deleted by the scripts; remove it when you no longer need it.

| Lane | Phases |
|---|---|
| `chromium` | `enroll`, `browsers` (Chromium), `revoke`, `egress` |
| `firefox` | `enroll`, `browsers` (Firefox), `egress` |
| `webkit` | `enroll`, `browsers` (WebKit), `egress` |
| `probe` | `probe` (it enrols the machines itself, through the API), `egress` |
| `allowance` | `probe` (the relay allowance's suite, `TestRelayAllowance*`, against a 50 MB allowance; and `TestOwnTabs`, whose switch is off there on the cross-site layout), `egress` |
| `cut` | `enroll`, `browsers` (the `cut` spec on Chromium, project `cut`), `egress`: machine c's media path cut at its router and the ICE restart (ADR-0017), on a topology of its own so that its relay allocations never meet the relay specs' accounting |
| `samesite` | `enroll`, `browsers` (`frame-site`, `hostile`, `signout`, `sharing-apps` and `own-tabs` on Chromium, project `samesite`), `probe` (the whole protocol suite), `egress`, against a control plane whose frames are same-site with the dashboard ([`control-samesite.json`](config/control-samesite.json): `*.u.lem.test`, production's layout until the frames' move and the self-host minimum) |

**The frames' site.** Every lane but `samesite` runs the resource frames on
`*.lemhost.test`, another registrable domain than the dashboard's
`app.lem.test`, as the hosted service runs them on `*.lemhosted.app` beside
`app.lem.gg` (ADR-0013 §7.1): the cross-site layout is the default
(ADR-0003's profile X). The `samesite` lane keeps the same-site layout
(profile S, `*.u.lem.test`) in the gate: terminals and the owner's own apps,
storage and framing (`hostile`), sign-out clearing (`signout`) and the
protocol suite, whose `TestSignIn` checks there that `app_sharing` stays off.
The suites read the lane's suffix from `LEM_E2E_SUFFIX` (`E2E_SUFFIX` to
`scripts/e2e.sh`).

**Own tabs** (ADR-0014) are on in `control.json` (`own_tabs`), so in every
lane on it: a resource's own tab is on `t<core>.lemhost.test`, cross-site
with the dashboard as production's `t<core>.lemhosted.app` is with
`app.lem.gg`, and same-site with the `a`/`r` frame it holds, as there
(`lemhosted.app` is not on the public suffix list, ADR-0014 §20 D2; nor is
`lemhost.test`). The samesite lane turns the switch on with its frames
same-site, so the site check keeps own tabs off there; the allowance lane
leaves the switch off on the cross-site layout. `scripts/e2e.sh` tells the
suites which (`LEM_E2E_OWN_TABS`, from the lane's configuration and
suffix). On the webkit lane the `own-tabs` browser tests are skipped:
Playwright's WebKit stops ("Assertion error") when the window the
Workspace opens swaps into the shell's browsing context group
(docs/adr/0014-measurements.md), so own tabs are not proven on WebKit
here; the probe's `TestOwnTabs` covers the protocol side.

**Chromium partitions storage as Chrome does.** Playwright launches
Chromium with `ThirdPartyStoragePartitioning` disabled, which Chrome has
enabled since 115; every Chromium project here turns it back on
([`tests/playwright.config.ts`](tests/playwright.config.ts)), so a
cross-site frame's storage is keyed by its top-level site, as in Chrome
(before, Chromium lanes ran frames with unpartitioned third-party
storage: docs/adr/0014-measurements.md, "Elsewhere"). Firefox runs with
its shipped Standard mode set explicitly (`network.cookie.cookieBehavior`
5, Total Cookie Protection). Playwright's WebKit partitions by top-level
site too (measured), but is not Safari: no ITP.

**Teardown.** Each topology is torn down by its project's compose label
(compose's own `down` by project name, then whatever still carries the
label), and the run fails if anything is left. It happens on any exit,
interrupts included; if the script is killed outright, a watcher it started
outside its process group does it once the script is gone.
[`scripts/e2e-teardown-test.sh`](../scripts/e2e-teardown-test.sh) kills a run
mid-phase with TERM and with KILL and checks that nothing is left (CI runs it
after the harness).

Setting `E2E_PHASES` or `E2E_PROJECTS` runs one topology instead (default
phases `enroll browsers probe revoke egress`). CI runs the same script
(`.github/workflows/e2e.yml`) and uploads `e2e/out/` when it fails.

### Short and full runs

Two tests are long only for their durations and sizes: O-18's 10-minute SSE
stream (`long`) and the test app's 100 MB each way through the relay
(`baseline`, and the probe's `TestApp`), which at the harness relay's
~0.5 MB/s takes about 7 minutes per lane. **`E2E_FULL=1`** runs them at
those sizes; without it, the default, O-18's stream runs 90 s (past the
60 s idle timeouts it crosses, beside the same 2 GB download) and 10 MB go
through the relay each way (direct transfers stay 100 MB). The assertions
are the same in both: only durations and sizes depend on `E2E_FULL`, never
which tests or assertions run, and nothing tagged `SECURE:` or `[secure]` is
skipped in either.

CI runs the short run on pull requests and the full run on every push to
the trunk and on `workflow_dispatch` (`.github/workflows/e2e.yml`), so a
regression only the soak finds is caught on the trunk, before a release.

**Retries.** With `CI` set (GitHub Actions sets it), the Playwright suites,
this one and `web/tests-runtime`, retry a failed test once, so one flake does
not cost a 25-minute rerun; locally there are no retries. A retry never turns
a security assertion into a pass: if any attempt fails on a `[secure]`
assertion the run fails, whatever the retry does
([`tests/lib/retry-reporter.ts`](tests/lib/retry-reporter.ts)). A test that
passed only on its retry is listed at the end of the phase's output (`RETRIED:`
lines, also in each lane's summary), in `results/retried.txt`, and in the
job summary with a warning annotation: a flake to look at, not to ignore.

## Topology

[`compose.yaml`](compose.yaml); every image is a target of
[`images/Dockerfile`](images/Dockerfile). Addresses are `<net>.<n>` of the
run's /24.

| Service | What | Address |
|---|---|---|
| `certs` | one-shot: a throwaway CA and one leaf for `app.lem.test`, `*.lemhost.test`, `*.u.lem.test`, `idp.lem.test`, `github.lem.test`, `evil.test`, `turn.test`. The CA key is deleted once the leaf is signed | no network |
| `dns` | dnsmasq, no upstream; `*.lem.test` and `*.lemhost.test` → `edge`, `evil.test`, `turn.test`; logs every query | .2 |
| `dns-engine` | the same for the machines, but `*.lem.test` → `edge-engine` | .3 |
| `edge` | nginx: TLS for the dashboard origin, the resource origins and the fake issuer; serves the hostile `evil.test` | .10 |
| `edge-engine` | the same nginx, the engines' only way to the control plane, so their control channel can be cut alone | .9 |
| `control` | `cmd/lem-control` with [`config/control.json`](config/control.json): `https://app.lem.test`, resource origins `*.lemhost.test` (cross-site; the samesite lane's [`control-samesite.json`](config/control-samesite.json): `*.u.lem.test`), SQLite, the fake issuer, `stun:` and `turn:` on UDP 3478 and `turns:` on TCP 443 (coturn REST credentials for the last two), as production lists them (TTL 10 min; [`control-ttl1m.json`](config/control-ttl1m.json): 1 min); sharing on, with the free plan's limits written out except `guest_connections`, 5 where the free plan has 8 (`TestSharing` reaches it with three grantees, each limited to 2), and an abuse contact | .11 |
| `coturn` | coturn as [`deploy/pins.env`](../deploy/pins.env) pins it (4.19.2), from the shipped template [`deploy/coturn/turnserver.conf`](../deploy/coturn/turnserver.conf), only its `CHANGE` lines filled in ([`config/coturn.sh`](config/coturn.sh)), the run's /24 allowed as a peer, and its log also in the `logs` volume (`coturn.log`) | .12 |
| `idp` | the fake OIDC provider ([`fakeoidc/`](fakeoidc/README.md)): users `alice` (owns the machines), `bob` (the person sharing invites), `dave` (a stranger to every share), `erin` (claims bob's address, unverified) and `carol` (not allowed: below) | .14 |
| `github` | the fake GitHub (the same binary, `FAKE_KIND=github`, at `https://github.lem.test`): accounts `alice-gh` (Alice's email, verified) and `bob-gh` | .15 |
| `a-tmux`, `a-engine`, `a-app` | machine a (below), enrolled **interactively** | .21 |
| `b-tmux`, `b-engine`, `b-app` | machine b, enrolled **unattended** (`--expect-issuer https://idp.lem.test --expect-account alice@lem.test`) | .22 |
| `nat` | machine c's home router ([`config/nat.sh`](config/nat.sh)): masquerades the `lan` network to the topology's, and carries nothing between `lan` and the browsers (.30) or the probe (.31) | .4, and `<lan>`.4 |
| `c-tmux`, `c-route`, `c-engine`, `c-app` | machine c, a VM behind NAT, enrolled unattended as b, on its own `lan` /24 (private, so coturn refuses it as a peer); `c-route`, one-shot, makes the router its default route | `<lan>`.23 |
| `playwright` | the browser suite ([`tests/`](tests)): Chromium, Firefox, WebKit | .30 |
| `probe` | the protocol suite ([`probe/`](probe)) | .31 |

### Machines

A machine is three containers sharing one network and PID namespace (the
`*-tmux` container's) and one `$XDG_RUNTIME_DIR` (a tmpfs volume), as the
processes of one user session do:

- **`*-tmux`** runs `lem-tmux.service`;
- **`*-engine`** enrols (first start only) and then runs `lem-engine.service`
  ([`config/machine-engine.sh`](config/machine-engine.sh));
- **`*-app`** is the test app ([`testapp/`](testapp/main.go)) on `127.0.0.1:8080`,
  as the same user; machine a's also on `127.0.0.1:8081`, a second loopback
  service that no page may make the proxy reach (`upstream.test` names it in the
  engines' resolver). Its `/headers` answers with the request headers it
  received (the guest's header strip, ADR-0013 §6.3); with `REUSEPORT=1` it
  binds with `SO_REUSEPORT`, so a second copy can listen beside the first
  (the program pin, §5.1); it ignores its arguments, so `testapp other` is
  the same program with other arguments.

**An engine below sharing apps.** The machine image also holds `lem-proto3`:
this checkout's engine built with control versions 1 to 3 only (a build
overlay in [`images/Dockerfile`](images/Dockerfile) cuts `hello.proto`; the
tree is not changed), as an engine from before sharing apps offers. While
`/logs/<M>-engine-proto3` exists, `machine-engine.sh` runs it instead of
`lem`; `TestSharingApps` sets the flag, restarts machine b's engine, then
removes it and restarts it again. Each start logs which binary it runs.
`lem-proto3` is not a genuine old binary: only the negotiated version is
old. It still reads this checkout's state, app shares included (schema 3),
and sends its inventory, so the control plane reconciles it and ends its app
shares `lost_on_machine`. A real engine from before sharing apps would open
that state as `newer_schema`, refuse everything and send no inventory, so
its app shares would stay `active` (still refused: every guest gate checks
the session's version). "Ends `lost_on_machine`" describes `lem-proto3`, not
a real downgrade.

**Standing in for `systemd --user`.** Containers have no user manager, so
[`userd/`](userd/main.go) runs each unit the way systemd would, from the unit
templates the installer places (`resources.Units`): `ExecStart` with
`@TMUX_BIN@`/`@LEM_BIN@` replaced and `%t`/`%E` expanded,
`RuntimeDirectory=` created 0700, `Restart=on-failure` with `RestartSec=` and
`RestartPreventExitStatus=`. For `lem-tmux.service` it also places `tmux.conf`
at `%E/lem/tmux.conf` and binds `%t/systemd/private`, the socket by which the
tmux provider decides that a user manager runs. Because tmux is a sibling
container, restarting a machine's engine container leaves its shells running
(ADR-0004 T4), which is what "restart the engine and reattach" tests.

What `userd` does **not** model, so the harness proves nothing about it:
`StartLimitBurst`/`StartLimitIntervalSec` (systemd stops a unit that crash-loops),
removal of the `RuntimeDirectory` when a unit stops, `NoNewPrivileges`,
`Wants=`/`After=` ordering, `KillMode`, and linger (units outliving the
login session). Those need a real `systemd --user`, which the P2 installer work
must smoke-test (`docs/reorientation/PLAN.md`).

**Enrolment.** Machine a runs `lem enroll` under `script(1)`, so it has a
terminal and prompts; its output goes to `/logs/a-enroll.log` and its input
comes from the FIFO `/logs/a-enroll.answer`. The Playwright `enroll` phase
reads the user code and key fingerprint from the log, signs in to the real
dashboard, types the code on its Enroll page, checks that the page shows the
machine's hostname and the same fingerprint, approves, reads the approver
shown on the machine, and types `yes`. Machine b matches
`--expect-issuer`/`--expect-account` and confirms alone. (Run without that
phase, the probe enrols the same way through the API.)

**Sign-up.** The control plane runs `signup: "allowlist"` (ADR-0006 §7.2), as
the hosted service does. Once the topology is up and before the first phase,
`scripts/e2e.sh` allows the harness's users the way an operator does, with
`lem-control admin allow` run in the control container beside the server:
`idp alice@lem.test`, `idp bob@lem.test`, `github alice@lem.test`,
`github bob@lem.test`, `idp dave@lem.test`, and erin by subject
(`idp https://idp.lem.test erin`: her address is unverified, so an email
entry would not admit her). carol has no entry, and bob-gh's address is unverified
at the fake GitHub, so the last entry admits nobody; the `signup` spec checks
both refusals.

**Containment.** Two `internal` networks (the topology's, and machine c's `lan` behind its router): no route out. Only the router `nat` and the one-shot `c-route` add a capability, `NET_ADMIN` alone (checked). No published ports, no
bind mounts, no Docker socket, no `--privileged`, no host networking; the
machines' engine and app containers join their tmux container's network
(`container:` mode). `scripts/e2e.sh` checks all of that on the containers
Docker actually created. Each lane's last phase, `egress` (the probe's
`TestZZEgress`), checks that nothing gets out and that no container of that
topology asked either resolver for a name outside it, over everything the lane
ran (so every engine, and `revoke`, are covered).

**Acting on the topology.** The suites have no Docker socket. To restart a
container one writes a request to `/logs/ctl/`; `scripts/e2e.sh` carries out
only `restart` of `a-engine`, `b-engine`, `edge-engine` and `control`,
`stop|start` of `a-engine`, `b-engine` and `control`, `udp-block c` and `udp-open c` (machine c's
UDP out, all but DNS, stopped at its router and let through again), `cut c`, `outage c` and `uncut c` (machine c's media path cut both ways at its router, [`config/nat.sh`](config/nat.sh) `cut`: `cut` drops every flow between machine c and coturn open at that moment, from then on, and lets new flows pass, as a network change does; `outage` drops everything between them; `uncut` undoes both; its control channel and DNS are never cut), `direct c` and `nodirect c` (a direct path between machine c and the browsers through its router, and none again; the probe stays out of reach), `restart coturn` (the cut lane only: coturn and then the relay meter, which shares its network namespace), and `reenrol b-engine` (machine b's state directory moved aside, as
the engine's removal message says, and its container restarted, so it runs
`lem enroll` again), and answers.

**Phases.** One runner container at a time per topology: `enroll`
(Playwright: both machines enrol through the dashboard), `browsers`
(Playwright, the engines of `E2E_PROJECTS`), `probe` (the protocol suite, all
but the egress check), `revoke` (Playwright: machine b is removed and enrols
again; after the browser and protocol suites, because it ends machine b), and
`egress`, last.

## The suites

**Protocol (`e2e/probe`, Go, `-tags e2e`).** A stand-in for the dashboard and
a resource frame that speaks the wire contract to the real control plane
and, over WebRTC, SWSP to the real engines, as `internal/control/web`'s
runtime frames it. It verifies the host proof (ADR-0002 §9) like the
dashboard, and it can also do what hostile app script can do with its own
connection, which the security tests use. Every security assertion's
message starts with `SECURE:`.

| Test | What |
|---|---|
| `TestRelayQuotaPerUser` | ADR-0006 §3.6 stage 1 and H1 (runs first, from `probe_relay_test.go`): allocations held by a relay-only and by an auto connection; one user's relay-only connections fill `user-quota` and the next fails cleanly; a credential freshly minted for the same user is refused with 486 while another user still gets all of his; closed connections give their allocations back (H2) |
| `TestRelayEgressPerUser` | H6: one user's 8 allocations driven both ways at twice `max-bps`; coturn sends at most 2 × `max-bps` out per allocation |
| `TestRelayAbandoned` | H2, a measurement (`LEM_E2E_TURN_ABANDON=1`): how long an allocation no one deallocates holds its user's quota, before and after its first Refresh; two relayed connections across a control-plane restart |
| `TestCoturn` | coturn runs the version `deploy/pins.env` pins, and warned about no line of the template (an unknown option is only a warning) |
| `TestSignIn` | sign-in through the fake issuer; `/v1/me`, its `app_sharing` true only with sharing on and the frames on another registrable domain (`SECURE:`) |
| `TestEnrollmentAndMachinesOnline` | both enrolments (above); both machines listed, online, with an inventory |
| `TestTerminals` | a terminal on each machine, direct and with relay forced (the selected candidate pair checked in each mode): input round trip, resize reaches the PTY, close and reattach to the same shell |
| `TestTerminalSurvivesEngineRestart` | the engine's container restarts; the browser reconnects to the same shell (same PID) |
| `TestControlChannelBlipKeepsTheTerminal` | `edge-engine` restarts (the engines' control channel drops and comes back); the live terminal connection carries on |
| `TestApp` | the test app published by port, direct and relayed: cookie login across a reload, WebSocket echo, SSE past 60 s, 100 MB upload and download byte-exact (relayed: 10 MB unless `E2E_FULL=1`); then deleted |
| `TestSharingApps` | ADR-0013 §13 between four people (`probe_sharing_apps_test.go`, one world, steps in order; SA-ids in the file): an app shared "Can use" by email is active on acceptance for 7 days, one engine grant; bob's guest connection gets the app's content, his label is not the owner's, a POST with his label reaches the app rewritten and one with the owner's label is refused; the owner's presence lists him using it within 2 s; his requests reach the app on upstream connections other than the owner's (SA-05); `Lem-*`, `X-Lem-*`, forwarding and identity headers in any case or with underscores never arrive, and the app gets the same headers for him as for the owner (SA-04); `CONNECT`/`TRACE`/`TRACK` in any case (the host's `invalid_argument` reset) and method-override headers naming them (the upstream's fixed 502) are refused for him and the owner; under the share he reaches nothing else (another app, port, path or Host, the owner's terminal, shell/tcp/file streams, machine b), a terminal share opens no app, owner-only operations and share routes, dave's and erin's use of his share: each the uniform not_found (SA-01, SA-09); a third guest connection per person and a sixth per app (the plan's 5) are `limit_reached`; guests hold 64 streams per person and 96 per app, then `busy`, and the owner still opens his 32 (SA-06, SA-14); his relayed download counts to his relay usage, not the owner's; **pin** (an app the owner runs in her own terminal on 18090): a second program beside it (`SO_REUSEPORT`), the program from another directory or with other arguments hold the guest (`502 app changed`, his WebSocket closed, a new one refused, `held` on both lists) while the owner is served; the pinned program back, he is served again; Continue sharing (`repin`) without a fresh sign-in is `reauth_required`, with one it pins what serves (SA-07); Give access with the app stopped is `unavailable` and the share stays accepted; deleting the app ends its share and closes his connection; Stop sharing closes his WebSocket, event stream, upload and connection within 5 s (SA-08); machine b's engine on `lem-proto3` (not a genuine old binary, see Machines): its app share ends `lost_on_machine`, its guest is refused, Give access is `engine_outdated` (SA-03), and works back on version 4, where deleting the app ends that share `resource_gone` (and on machine a, on the engine's first run after enrollment: #234); a 5-minute share's streams end at its not_after with the control plane stopped. On the samesite lane only the gate: an app's share is the uniform not_found (SA-01) |
| `TestForeignOriginIsRefusedByTheEngine` | a POST and a WebSocket upgrade with a foreign Origin (another site, `null`, another app's origin) are refused by the engine and never reach the app; the app's own origin reaches it rewritten to `http://127.0.0.1:8080` |
| `TestProxyTargetCannotBeChosen` | ADR-0001 #4: machine a's second loopback listener (8081) answers when published (precondition), but under an app published on 8080 no path naming it (`/127.0.0.1:8081/…`, `/http://…`, `//…`, `localhost`, `[::1]`, `upstream.test`, …) and no `Host`/`X-Forwarded-*`/`Forwarded` header reaches it: `/whoami` always reports port 8080 and Host `127.0.0.1:8080`; a SYN for another app gets `not_found` |
| `TestPeerConnectionReachesOnlyItsOwnApp` | ADR-0001 #6 / ADR-0003 §7: with an app's connection, its own app only; terminals, other machines, fork stream types: the uniform `not_found` |
| `TestSecondAccountGetsUniformNotFound` | bob sees no machine; alice's machine and a nonexistent one get byte-identical 404s for resources, connections and operations |
| `TestControlChannelCannotBeTakenOver` | ADR-0001 #2: forged `auth.response` for machine a → 4001, a control socket with an Origin header refused; machine a's engine logs no control-session end (no superseded close, no reconnect) during the attempts, stays online and keeps its terminal |
| `TestBehindNAT` | machine c, behind NAT and out of the probe's reach (`probe_vm_nat_test.go`, after the rest): with its UDP open, `auto` connects through the probe's relay (about 8 s, the host's relay wait); with its UDP blocked (TCP out only), `auto` fails (connection.error after 30 s: the host has no relay of its own on `auto`, ADR-0006 §3.6) and relay only connects at once. The dashboard's fallback (below, `nat`) is what makes `auto` work there |
| `TestTURNCredentials` | ADR-0001 #3: no credential without an authorised connection; each lives ≤ 600 s; the username is `<expiry>:<h>` with one relay handle for all of the user's connections, not the user ID (ADR-0006 §3.6); connection requests are rate limited |
| `TestSignOutClosesLiveTerminals` | sign-out: the live terminal closes within seconds, the signaling socket gets 4001, the cookie is dead |
| `TestICERestartKeepsTheTerminal` | ADR-0017: the page's signaling socket closes and a new one takes the connection back by an ICE restart (direct and relay only); the stream opened before carries on, on the same shell |
| `TestICERestartOnlyForTheSameSession` | SECURE: another user and another sign-in session of the same user get the uniform refusal for the orphaned connection; its own session then restarts it |
| `TestICERestartOrphanEndsAtSignOut` | SECURE: a connection whose signaling socket closed still ends within seconds of sign-out |
| `TestICERestartTakesOverAHalfOpenSocket` | ADR-0017: the path of the page's old socket is cut with no close frame and no FIN (nothing crosses either way after), so the control plane still sees it open; the new socket's restart waits out the probe's ping (≥ 2 s), takes the connection and keeps the terminal |
| `TestICERestartLeavesALivePageAlone` | SECURE: a second socket of the same session asking for a connection whose page answers the ping is refused uniformly; the page keeps its socket and connection |
| `TestICERestartNeedsThePong` | SECURE: a peer that never answers the restart's `session.ping` gets no `connection.established` |
| `TestICERestartAnswerMustCarryTheCertificate` | SECURE: a restart answer with another fingerprint ends the connection on the engine |
| `TestICERestartOrphanEndsWithItsShare` | SECURE: a guest's connection whose socket closed ends when the share is revoked, and no restart takes it back |
| `TestSharing` | ADR-0010 phase 1 between three people (`probe_sharing_test.go`, one world, steps in order): an invitation bound to bob's address is `invitation_mismatch` with its link and the uniform not_found by ID to dave (verified, another address) and erin (bob's address, unverified); bob accepts, which grants nothing until alice confirms with a fresh step-up (a page built for another user cannot); a confirm naming another account, role or lifetime is `conflict`, of two at once one is the grant, and machine a's engine logs exactly one grant. **Can view**: the connection's mode is view and a control SYN is refused; the view opens at the owner's window size, no scroll, no program copies (its SYN reply says `copy` false); the owner's presence lists bob within 2 s and her terminal shows `Lem: "Bob" joined (viewing)`; her output reaches him live; his line, signals, resize, scroll, odd tags and tmux keys (`(` `)` `L` `s` `w` `D` `[`) change nothing (her shell reads her line, the pane's history and `stty size` unchanged, no session switch); with her detached his view alone never sizes the window; he reaches nothing else (other terminals, machine b, apps, shell/tcp/file streams, machine actions, re-sharing, the owner's share calls: each the uniform not_found), nor does dave. **Can type**: needs a step-up to invite; bob's input arrives, "(can type)" shown; he leaves and his connection closes within 5 s. **Caps** (bob, dave and erin share TC): two attachments per grantee over all their guest connections, two guest connections per grantee (`limit_reached`, `guest_connections_per_person`), six guest attachments per terminal (the owner can still attach), the plan's guest connections per terminal (5 here) then `limit_reached`; **Stop sharing** with bob closes his connection within 5 s and leaves dave's, a permit minted before is useless, a new one refused, the owner's presence drops him and her terminal names his leaving (a line is per person: can-type joins, then departures). Stop sharing while machine b's engine is offline: no guest connection is admitted when it is back. A link invitation is anyone's once and grants nothing unconfirmed. Ten refusals, then a valid link is `rate_limited`. A 5-minute share expires with the control plane stopped: the engine ends the view at its not_after (± 1.5 s / 5 s). Confirm and a Can type invitation without a fresh step-up: `reauth_required` |
| `TestOwnTabs` | ADR-0014 §11, OT-19 (`probe_tabs_test.go`): with own tabs on, `/v1/me`'s `own_tab`, a `t` host's document is the shell, its nonce route answers, a terminal frame's `frame-ancestors` are the dashboard and its own `t` host only (`SECURE:`); with them off (the allowance lane: the switch; the samesite lane: the site check), `own_tab` absent, a `t` host's documents are byte for byte Lem's refusal page (a frame's page at top level gets the same), its API routes, `POST /v1/tabs`, `/v1/tabs/copy` and `/v1/tabs/resolve/…` the dashboard's uniform not_found, `/tab/<label>` the dashboard's page for any address, and a frame's `frame-ancestors` the dashboard alone (`SECURE:`); no `t` host sets a cookie |
| `TestZZEgress` | no route out; no out-of-topology DNS lookup by any container of the topology, over the whole lane (its own `egress` phase, last); own tabs' `t` hosts are in the topology for the browsers and the probe, never for the engines |

**Browser (`e2e/tests`, Playwright 1.65, `--project` chromium, firefox,
webkit).** The real dashboard (`web/dashboard`, built into the control
image), the real worker and frames (`internal/control/web`), the real
engines. Every security assertion's message starts with `[secure]`. Evaluating
in an app's content frame is acting as that app's own script; what reached
the app is the test app's own record (`/_seen`), and what an engine admitted
is its log. Chromium is required; Firefox and WebKit run every spec except
those listed under *Skips*.

| Spec | What |
|---|---|
| `enroll` | the three machines approved on the Enroll page, which shows the machine's name and key fingerprint; both online in the machine list |
| `baseline` | signed out then in, both machines online; a terminal on each machine, direct and relay-only (the selected path read from the tab): input, resize, close the tab and reattach; engine restart and reattach (Chromium); the test app direct and relay-only: cookie login across a reload, WebSocket echo, SSE past 60 s, 100 MB up and down byte-exact (relay-only: 10 MB unless `E2E_FULL=1`; the relay timeout sized for coturn's `max-bps`), then deleted; each relay spec starts with the user holding no relay allocation |
| `hostile` | ADR-0001 #5 and #6 and the D5/D6 rows re-expressed; O-03, O-04, O-05, O-07 (the engine's admissions), O-08, O-09, O-10, O-11, O-12, the reload spec, the strict-CSP shim, the Origin rule through the real engine (method override included), O-21 |
| `restart` | ADR-0006 D-1: the control plane stops with a terminal open; the terminal keeps working while it is down; once it is back the dashboard reconnects on its own (one permit request, one reconnect spent) to the same shell |
| `relay` | ADR-0006 §3.6 (H1/H2), each spec starting with the user holding no relay allocation: a page closed with a relay-only tab gives every allocation back within 5 s (the frame closes its connection on `pagehide`); a control-plane restart with two relay-only tabs: both reconnect over the relay (a refused relay-only reconnect is tried once more); coturn's view printed for the record |
| `nat` | the v0.1.0 field report (a phone opened a terminal on a VM behind NAT: `auto` failed twice, relay only connected at once), on machine c: with its UDP open an `auto` tab opens over the relay (about 8.4 s); with its UDP blocked too an `auto` tab opens over the relay by itself, through the dashboard's fallback to relay only after 15 s (`connection.ts`, 11), within 25 s; relay only opens at once (control) |
| `cut` | ADR-0017 end to end, lane `cut` only (project `cut`, Chromium): a terminal on machine c, whose media path is then cut both ways at its router (`cut c`: the flows open at the cut dropped, new ones passing, its control channel up). On `auto` and relay only: the engine's ICE goes disconnected (about 5 s), the page asks for a restart, and the same connection comes back (the same cid established again, no permit, no `connection.open`, no reconnect spent, the engine's log `restart done`); keys typed while no path existed arrive in order in the same shell (its PID in the output), and the screen from before is still there; relay only: every candidate of the restart's round, both ways, is a relay candidate and the engine's restarted pair is relayed (`[secure]`). The session ends during a cut: the engine ends the connection (`revoked`) over its control channel, no restart is taken or begun, no permit asked, and nothing typed in the cut reaches the shell (`[secure]`). An outage (`outage c`, nothing passes) longer than a restart can bridge: the page falls back to a new connection to the same shell. Machine b on `lem-proto3` (control versions 1 to 3): after a signaling blip the restart the page asks for is refused (`connection.error`, no `connection.restarting`), and the page makes one new connection to the same shell, spending one reconnect; b is back on `lem` afterwards. The control first: the same blip on b's own engine is answered with `connection.restarting` and the same connection comes back. With a direct path (`direct c`): an `auto` terminal on a pair without a relay, the cut, and the same connection back by a restart, keys in order, no permit. coturn restarted under a relay-only terminal: the same connection back by a restart, every candidate of the round relay and the engine's pair relay/relay (`[secure]`) |
| `mobile` | Chromium only (the touches are CDP's): a terminal at a 390 px phone size has 80 columns or more (`stty size`); a one-finger drag at the shell prompt scrolls tmux's history (copy mode, about one line per row of travel), and typing returns to the live screen first; over a program in the pane that tracks the mouse (SGR), the drag is wheel reports at the cell under the finger, passed through tmux with its mouse option off |
| `signup` | ADR-0006 R-2: an identity without an allowlist entry (carol at the OIDC fake) and one whose email entry names an address the provider has not verified (bob-gh) each end on the "No access yet" page (never "invite") with no session; the allowed users sign in at both providers; a refusal leaves the session the browser already holds as it was |
| `signout` | the host closes the live terminal within seconds; a terminal kept through a signaling blip ends within seconds when the session ends elsewhere, and nothing reconnects; O-15 (strict on every engine), O-15c (IndexedDB opens in flight: on Firefox only, pending and told, then cleared once T2 closes), O-15b, O-16; the clear frame obeys only the dashboard; a logout held back while the same user signs in again from a fresh navigation ends the old session, never the new one (`session_id`) |
| `workspace` | the workspace is the control plane's: made in one browser, it is in a fresh one of the same user, where restoring it (and reloading) connects only the tab shown; another user's browser never sees it. The sign-in helper empties the user's workspace (`PUT /v1/workspace`) once per test, so each test starts from an empty one |
| `long` | O-18: a 10-minute SSE stream (90 s unless `E2E_FULL=1`) and a 2 GB byte-checked download at once on one connection (direct; Chromium and Firefox); O-19: two tabs on one app, one closed mid-download, the other's download completes and its connection keeps serving |
| `sharing` | Chromium: three people signed in at once in contexts of their own (`lib/people.ts`: owner alice, grantee bob, stranger dave), sharing's lists answer each, and the owner's machine presence is hers only. The flows are the probe's `TestSharing` until the dashboard has sharing's pages (and the frame runtime a view mode) |
| `sharing-apps` | ADR-0013 from browsers (`lib/people.ts`), cross-site lanes: the owner shares the test app by email from its tab (the §11 copy shown before Invite), bob accepts and opens it from Shared with me; his frames are on his own label from the moment they are made (`[secure]`), with Lem's worker on it, the label top-level is the refusal page, the owner's tab shows him "(using)". The same app, hostile, as bob (SA-11, `[secure]`): no reach into the dashboard's page, no session cookie on its request to the dashboard, no cookie of its own for the dashboard's host, the dashboard and the owner's label refused as frames (beside a framable page that renders), forged `fp`/`ready`/`answer`/`state` messages while his tab reconnects get no permit (the reconnect's own request carries its own fp); his sign-out clears the shared app's origin. Signed in again, Stop sharing: his tab says Access ended, and at the host's close his frame reaches nothing and nothing reconnects; once the tab is closed the next load clears the origin. (Storage across people is not checked here: each person is a browser context of his own, so it could not fail.) Chromium: a link share waits for Review and Give access; another program on the port pauses him (`502 app changed`, "Paused for guests" for the owner, "The app changed" for him) until Continue sharing (with a sign-in when the last is not recent); Give access with the app stopped says so and waits. Samesite lane: an app has no Share… and `POST /v1/shares` for it is 404 (`[secure]`) |
| `frame-site` | ADR-0013 §7.1 and §14 PR 1, on every browser lane (cross-site) and the samesite lane (same-site): `/v1/me`'s `app_sharing` (`[secure]`); **B-4** a terminal works and Lem's worker registers and controls the app's frames; **B-6** the app's cookie jar, IndexedDB and `localStorage` survive a reload, and a browser restart (a persistent profile closed and launched again), except WebKit's cross-site `localStorage`, which lasts the session only (measured; the test expects it, so it fails the day WebKit keeps it); **B-8** Chromium with third-party cookies blocked (precondition: a native third-party cookie is refused) and Firefox's strict tracking protection; the dashboard's session cookie never reaches a frame host (`[secure]` on the samesite lane, where a `Domain=` session cookie would, with the precondition that a cookie planted on the frames' site shows in a frame host's request; cross-site no cookie of the dashboard's host can, whatever Lem does, so there it only documents the layout); `[secure]` app script's credentialed request to the dashboard carries no session cookie (read on the server side, from the edge's harness-only `/__e2e/session-seen`, which says whether the cookie arrived and never its value: Playwright does not report the cookies of a worker-controlled frame's requests), and a frame's `Domain=` cookies never reach the dashboard's host. On the samesite lane the last two are asserted as ADR-0003 §8.1's residuals (the dashboard does receive both): what the cross-site checks would see without the move |
| `own-tabs` | ADR-0014 build step 6, on the chromium and firefox lanes (cross-site, own tabs on; skipped on webkit, see "Own tabs" above) and the samesite lane (off), people as `lib/people.ts`: **OT-E01** the owner opens a terminal in its own tab from the Workspace's pane menu (the window, the dashboard's `/tab/<label>` taking the Workspace's intent, the land page's exchange), on its own `t` host with the address `/` (`[secure]`), unmarked, types and reads the output, which the Workspace's pane of the same shell shows too; keys typed while a restore's check covers the tab (its `pageshow`, the check held at the token route) never reach the shell, the page under the cover being inert (`[secure]`, N3); **OT-E02** the owner's app in its own tab: its frame, its cookie sign-in and storage across a reload of the tab, a WebSocket; a bookmarked deep path in the same browser goes on with the tab session it holds, through the armed interstitial, and the app sees nothing of it before the click (`[secure]`), then gets the path and query; **OT-E03** a guest who can use the app opens it in his own tab from his Workspace: marked Shared with you, by the owner, Can use, no Stop sharing, his own label (`[secure]`); the owner's Stop sharing ends the tab `share_ended`, frames the clear, and his copy of the app's data is gone (read in the tab's own partition, after a precondition that the probe sees it: `[secure]`); **OT-E04** a guest who may only view a terminal: his keys in his own tab never reach the owner's shell (`[secure]`); **OT-E05** Sign out in the dashboard ends the owner's tab `signed_out`, clears the app's data (`[secure]`), and the reloaded tab comes back neither live nor reaching the app (`[secure]`); **OT-E06** the tab's address in a profile signed in to nothing ends at the dashboard's sign-in, and in the stranger's: Nothing here, no code minted, no request to a resource origin, no bar (`[secure]`); **OT-E07** (Chromium) over the relay (machine c, behind NAT): the owner's tab holds an allocation on his own relay handle, a guest's on his shared one and none on his own (`[secure]`). **OT-E08** (samesite lane) no `own_tab` in `/v1/me`, no menu item, `/tab/<label>` is Nothing here, and a `t` host top level is the refusal page and runs no shell (`[secure]`) |
| `revoke` | the owner removes machine b with a terminal open, and a second page's terminal on it in a signaling blip: both close within seconds, the engine exits with status 3 and the removal message and is not restarted, the machine is listed `revoked`; the same host enrols again as a new machine |

### What the browser suite does not prove

- **Firefox certificates.** Playwright's Firefox cannot be made to trust the
  run's CA, so it runs with `ignoreHTTPSErrors`: Firefox proves nothing about
  certificate handling (Chromium and WebKit trust the run's CA and check it).
- **Firefox service workers** run under `dom.serviceWorkers.testing.enabled`
  (needed with certificate errors overridden): their behaviour is shown only
  under that testing preference.
- **Private windows, iOS and Brave are by hand.** B-8 is automated where a
  browser can be put in the mode here (Chromium with third-party cookies
  blocked, Firefox strict); every Chromium and WebKit context is already an
  off-the-record one. Safari on iOS and macOS with ITP as shipped, Firefox's
  and Safari's private windows and Brave are checked by hand (ADR-0006
  §5.3, `docs/operations/frame-domain.md`).
- **Firefox speculation is off** (DNS prefetch, the predictor, speculative
  connections): it resolved the `support.mozilla.org` links on its own error
  pages. That suppresses only lookups the browser makes ahead of a click; every
  request a page actually makes still resolves and is logged, and Chromium and
  WebKit run without such preferences.
- **Storage checks read the app's own partition.** Cross-site, every engine
  keys a framed origin's storage by the top-level site, so the storage probe
  is framed under the dashboard's origin, as the app is: the control plane's
  own dashboard document (D's real headers), its scripts refused so that no
  dashboard code runs, frames the app origin's `/__bb/clear` (or a
  terminal's `/__bb/term`), which acts only on the dashboard's message. On
  the samesite lane, WebKit keeps a top-level page and a framed page of one
  origin in separate partitions (measured), so the probe is framed there
  too (a page Playwright serves at D's origin); on Chromium and Firefox,
  where the app's origins and D are one site, it is a top-level page of the
  origin. Each storage check (O-03,
  O-15, O-15b, O-16) first asserts that the probe sees what was planted in
  `localStorage`, CacheStorage and IndexedDB (`expectProbeSees`), so a probe
  that cannot see a store fails instead of passing.

### Skips

Three, each by scope, none for a limit of an engine or of this harness:

| Engine | Spec | Why |
|---|---|---|
| Firefox | `baseline` › the engine restarts: the terminal reattaches to the same shell | one engine restart per run is enough: it tests the host, not the browser; Chromium runs it (and the probe's `TestTerminalSurvivesEngineRestart`) |
| WebKit | the same | the same |
| WebKit | `long` › O-18 | O-18 is a Chromium and Firefox row (ADR-0003 §11.1) |

The three specs the fakes-based suite (`web/tests-runtime`) cannot run on
Firefox (O-12, the reload spec, O-15: a second connection in one origin
gathers no candidates against its fake host) run and pass on Firefox here.

## The ratchet

[`known-failing.txt`](known-failing.txt) is the Playwright suite's list of
tests expected to fail, each on a `[secure]` assertion; the reporter fails the
run on any other failure and on a listed test that passes. It is empty: the
eight ADR-0001 entries it held (D2 listener eviction, D3 TURN credential
lifetime, minting and rate limit, D4 proxy target bypass, D5 frame messages
and routing, D6 peer-connection exposure) are re-expressed for the new flow
(`hostile` above, and the probe's `TestProxyTargetCannotBeChosen`,
`TestPeerConnectionReachesOnlyItsOwnApp`, `TestTURNCredentials`) and pass.
The protocol suite has no list: every test must pass.

## Disk

The harnesses (`scripts/e2e.sh`, `runtime-e2e.sh`, `runtime-mutations.sh`,
`go-test.sh`) reuse what they build, so the disk they use plateaus:

- **Images** have per-checkout tags, built once per run and shared by every
  lane and run of that checkout, by no other: `lem-e2e/<name>:dev-<id>` (or
  `E2E_TAG`), `lem-rt-<name>:local-<id>` (or `RT_TAG`),
  `lem-go-test:local-<id>`, where `<id>` is the first 8 hex digits of the
  SHA-256 of the checkout's absolute path (`LEM_CHECKOUT_ID` in
  [`scripts/lib/build.sh`](../scripts/lib/build.sh)). So worktrees on
  different branches can run at once without one running the other's code,
  and a rebuild replaces its checkout's set rather than adding one; there
  are no per-run tags. Layers are shared between checkouts (one image store,
  one builder cache), so another checkout's set costs only the layers that
  differ. Each image carries the labels `org.lem.harness` and
  `org.lem.checkout=<checkout path>`; a rebuild leaves its predecessor
  dangling, and the script removes dangling images with the harness label,
  and only those. `go-test.sh` runs its image by the ID it just built, and
  so do the dashboard checks of `gate.sh`, `dev.sh` and
  `dashboard-mutations.sh` (tag `lem-dashboard:local-<id>`, labelled like
  the rest; the command in `CLAUDE.md` still tags `lem-dashboard:local`).
  The runtime harness's project, network and addresses are fixed
  (`lem-rt`, `172.30.232.0/24`), so its runs take turns: through a lock file
  (`/tmp/lem-rt-<uid>.lock`, `RT_LOCK`, waited for at most `RT_WAIT`
  seconds, default 3600), which covers one user's runs that share `/tmp`;
  and, for runs that do not see that file (another user, a sandbox with its
  own `/tmp`, an older script), a check on the Docker daemon: while a
  `lem-rt` container of another checkout is running, or Docker cannot list
  them, the run waits and never tears it down. A short window remains
  between that check and `up`.
- **Build cache** lives in Lem's own BuildKit builder, `lem` (the
  docker-container driver; `LEM_BUILDER`), created on first use. Its
  garbage collection keeps it under 12 GiB (`LEM_BUILD_CACHE_MAX`), and
  after each build the script prunes it to that bound. Nothing prunes the
  default builder or anything not Lem's. Go builds use a compiler cache
  mount in that builder, so a source change recompiles only what changed.
- **Containers, networks, volumes** are per run (the project name) and go
  at teardown (above).

Steady state, measured (one full run, then four builds after a source
change each, with the runtime suite and the Go gate in between): 16 Lem
images, about 8 GB by their nominal sizes, most of it the Playwright base
the e2e and runtime images share (on a machine that already had the base
images they added 1.3 GB), the same after every run; the `lem` builder's
cache 7.2 GB after a cold build, then about 80 MB more per source change,
capped at 12 GiB; each further checkout that runs the harness adds its own
set of images, of which only the layers that differ from the others' take
disk. [`scripts/e2e-clean.sh`](../scripts/e2e-clean.sh) removes all of
it (every `lem-e2e-*` and `lem-rt` project, every Lem-tagged image of every
checkout, the older shared and per-run tags, the `lem` builder with its
cache) and nothing else. It prints exactly what it will remove and acts only
after a typed `yes`, or with `--yes`; `--dry-run` only lists. It refuses
while anything of a harness is live, naming which checkout each running
container belongs to (a running container of a `lem-e2e-*` or `lem-rt`
project or with the harness label, a build running on the `lem` builder),
unless given `--force`. Two narrower modes never touch the builder or
another checkout's things, and refuse only while their own are live:

- `--mine`: this checkout's compose projects (`lem-e2e-<id>-*`, or any whose
  containers were made from its `e2e/` or `web/tests-runtime/`), go-test's
  container and network, and the images labelled with its path. Safe while
  other checkouts run.
- `--stale`: the same for every checkout that no longer exists, on positive
  evidence only: a path named by an `org.lem.checkout` label (or a compose
  working directory) whose parent is a searchable directory without it, or
  that is a searchable directory without `.git`, as a removed worktree
  leaves. A path it cannot tell about (parent missing or unreadable, as from
  another mount namespace) is kept and listed. `--stale --dry-run` is
  read-only and cheap: run it routinely.

Per-checkout images are not removed by anything automatic: before a worktree
is removed, run `scripts/e2e-clean.sh --mine --yes` in it, and `--stale`
clears what removed worktrees left. Every harness run ends with one line
giving the checkout's image count and nominal size, and that command.

Every Docker listing the clean makes is checked: if one fails, it removes
nothing and exits 1 (a failed listing must not read as "nothing running").
`--mine` and `--stale` refuse, even with `--force`, while a chosen project
has running containers of another checkout.
[`scripts/e2e-clean-test.sh`](../scripts/e2e-clean-test.sh) checks those
guards without removing anything, against the real daemon;
[`scripts/harness-test.sh`](../scripts/harness-test.sh) checks them, the
output-directory guard and `--stale`'s evidence in a container, against a
fake `docker`.

The harness tests are one file per section in `scripts/test/harness/`
(`NN-<name>.sh`, shared fakes and helpers in `lib.sh`), run in order by the
runner `scripts/test/harness-test.sh`. A new guard goes in a new numbered
file, not appended to an existing one, so pull requests adding guards do not
conflict.

### Several agents at once

Each agent works in a git worktree of its own (`.claude/worktrees/agent-*`).
A worktree is a checkout of its own here: its id is its own directory's
(`git rev-parse --show-toplevel`), never the main checkout's, so its image
tags, `lem-e2e-<id>-*` projects and labels are its own, and `--mine` in one
worktree never chooses another's (harness tests, section 22). Run every
script from inside your own worktree: the id comes from the directory you
run in, not from where the script lives. `scripts/gate.sh` prints its
checkout and id first and keeps its logs in `/tmp/lem-gate-<id>.*`: read
only your own. What concurrent gates still share:

- the runtime suite (`lem-rt`, one fixed project and subnet): its runs take
  turns on the lock, so a gate that needs it can wait behind several others
  (up to `RT_WAIT`). For specs alone, `scripts/rt-box.sh` (no lock) or
  `scripts/gate.sh --quick`;
- the `lem` builder and its 12 GiB cache: builds run side by side, and the
  prune after each build keeps the cache to its bound for all of them;
- the machine itself: every e2e topology takes CPU, memory and two /24s
  under 172.30.0.0/16. The /24s are reserved when picked
  (`lem_pick_subnet`, `/tmp/lem-subnets-<uid>/`), so runs picking at once
  never take the same one.

Each agent keeps its scratch files in a folder of its own (a scratch
directory named for the agent or its branch), never in a shared one: fixed
names such as `gate.log` or a PR body file are otherwise overwritten by the
next agent. `scripts/e2e-clean.sh` without `--mine` or `--stale` removes
every checkout's leftovers: with others at work, use `--dry-run` only.
Each worktree's images cost only their own layers (the source and the
binaries built from it); the base images, dependencies and build cache are
shared.

## Debugging a failure

- `e2e/out/<lane>.log`: a lane's output; `e2e/out/<lane>/<phase>.log`: each
  phase's; `e2e/out/<lane>/playwright-<phase>/`: Playwright's traces,
  screenshots and the HTML report of failed tests.
- `e2e/out/<lane>/logs/`: the enrolment transcripts, each engine's log (`*-engine.log`),
  the DNS query logs.
- `e2e/out/<lane>/compose.log`: control plane (debug), edges, coturn, tmux, apps.
- Keep a topology up and poke at it (pick any free /24):

  ```bash
  export E2E_PROJECT=lem-e2e-dbg E2E_NET=172.30.199 E2E_TAG=dbg-$USER   # a tag no run uses
  set -a; . deploy/pins.env; set +a                                     # COTURN_IMAGE
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT --profile run build --builder lem
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT up -d
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT run --rm playwright pnpm exec playwright test --project=enroll
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT run --rm playwright pnpm exec playwright test --project=chromium -g O-12
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT run --rm probe -test.v -test.run 'TestSignIn|TestTerminals'
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT --profile run down -v   # always, afterwards
  ```

  A second probe run on a topology kept up reuses the machines it finds
  enrolled. Tests that ask the harness to restart a container need
  `scripts/e2e.sh`.
