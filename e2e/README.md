# End-to-end harness

The merge gate of [`docs/reorientation/PLAN.md`](../docs/reorientation/PLAN.md): the
real control plane and agents, built from this checkout, on a self-contained
Docker network, with machines enrolled through the real flow.

```bash
scripts/e2e.sh                               # everything; non-zero on any failure
scripts/e2e.sh -test.run 'TestTerminals'     # extra arguments go to the probe's test binary
E2E_CONTROL_CONFIG=control-ttl1m.json scripts/e2e.sh -test.run TestTURNExpiry   # 1-minute TURN credentials
```

The script picks a project name (`lem-e2e-<random>`) and a free `172.30.x.0/24`
for the run, so two checkouts can run it at once; builds the images (the only
step with network access); starts the topology; checks containment; runs the
suite; copies logs to `e2e/out/` (or `$E2E_OUT`) and tears down containers,
network and volumes, whatever happened. CI runs the same script
(`.github/workflows/e2e.yml`) and uploads `e2e/out/` when it fails.

## Topology

[`compose.yaml`](compose.yaml); every image is a target of
[`images/Dockerfile`](images/Dockerfile). Addresses are `<net>.<n>` of the
run's /24.

| Service | What | Address |
|---|---|---|
| `certs` | one-shot: a throwaway CA and one leaf for `app.lem.test`, `*.u.lem.test`, `idp.lem.test`, `evil.test`, `turn.test`. The CA key is deleted once the leaf is signed | no network |
| `dns` | dnsmasq, no upstream; `*.lem.test` → `edge`, `evil.test`, `turn.test`; logs every query | .2 |
| `dns-agent` | the same for the machines, but `*.lem.test` → `edge-agent` | .3 |
| `edge` | nginx: TLS for the dashboard origin, the resource origins and the fake issuer; serves the hostile `evil.test` | .10 |
| `edge-agent` | the same nginx, the agents' only way to the control plane, so their control channel can be cut alone | .9 |
| `control` | `cmd/lem-control` with [`config/control.json`](config/control.json): `https://app.lem.test`, resource origins `*.u.lem.test`, SQLite, the fake issuer, coturn REST credentials (TTL 10 min; [`control-ttl1m.json`](config/control-ttl1m.json): 1 min) | .11 |
| `coturn` | coturn from the shipped template [`deploy/coturn/turnserver.conf`](../deploy/coturn/turnserver.conf), only its `CHANGE` lines filled in ([`config/coturn.sh`](config/coturn.sh)) and the run's /24 allowed as a peer | .12 |
| `idp` | the fake OIDC provider ([`fakeoidc/`](fakeoidc/README.md)): users `alice` and `bob` | .14 |
| `a-tmux`, `a-agent`, `a-app` | machine a (below), enrolled **interactively** | .21 |
| `b-tmux`, `b-agent`, `b-app` | machine b, enrolled **unattended** (`--expect-issuer https://idp.lem.test --expect-account alice@lem.test`) | .22 |
| `probe` | the protocol suite ([`probe/`](probe)) | .31 |

### Machines

A machine is three containers sharing one network and PID namespace (the
`*-tmux` container's) and one `$XDG_RUNTIME_DIR` (a tmpfs volume), as the
processes of one user session do:

- **`*-tmux`** runs `lem-tmux.service`;
- **`*-agent`** enrols (first start only) and then runs `lem-agent.service`
  ([`config/machine-agent.sh`](config/machine-agent.sh));
- **`*-app`** is the test app ([`testapp/`](testapp/main.go)) on `127.0.0.1:8080`,
  as the same user.

**Standing in for `systemd --user`.** Containers have no user manager, so
[`userd/`](userd/main.go) runs each unit the way systemd would, from the unit
templates the installer places (`resources.Units`): `ExecStart` with
`@TMUX_BIN@`/`@LEM_BIN@` replaced and `%t`/`%E` expanded,
`RuntimeDirectory=` created 0700, `Restart=on-failure` with `RestartSec=` and
`RestartPreventExitStatus=`. For `lem-tmux.service` it also places `tmux.conf`
at `%E/lem/tmux.conf` and binds `%t/systemd/private`, the socket by which the
tmux provider decides that a user manager runs. Because tmux is a sibling
container, restarting a machine's agent container leaves its shells running
(ADR-0004 T4), which is what "restart the agent and reattach" tests.

**Enrolment.** Machine a runs `lem enroll` under `script(1)`, so it has a
terminal and prompts; its output goes to `/logs/a-enroll.log` and its input
comes from the FIFO `/logs/a-enroll.answer`. The probe reads the user code and
key fingerprint from the log, approves as the dashboard does (sign-in,
step-up, `POST /v1/enrollments/lookup` and `/approve` with the Origin check),
checks that the lookup shows the machine's hostname and the same
fingerprint, reads the approver shown on the machine, and types `yes`.
Machine b matches `--expect-issuer`/`--expect-account` and confirms alone.

**Containment.** One `internal` network: no route out. No published ports, no
bind mounts, no Docker socket, no `--privileged`, no host networking; the
machines' agent and app containers join their tmux container's network
(`container:` mode). `scripts/e2e.sh` checks all of that on the containers
Docker actually created. The probe's `TestZZEgress` then checks that nothing
got out and that no container asked either resolver for a name outside the
topology.

**Acting on the topology.** The probe has no Docker socket. To restart a
container it writes a request to `/logs/ctl/`; `scripts/e2e.sh` carries out
only `restart|stop|start` of `a-agent`, `b-agent`, `edge-agent` and
`control`, and answers.

## The suites

**Protocol (`e2e/probe`, Go, `-tags e2e`).** A stand-in for the dashboard and
a resource frame that speaks the wire contract to the real control plane
and, over WebRTC, SWSP to the real agents, as `internal/control/web`'s
runtime frames it. It verifies the host proof (ADR-0002 §9) like the
dashboard, and it can also do what hostile app script can do with its own
connection, which the security tests use. Every security assertion's
message starts with `SECURE:`.

| Test | What |
|---|---|
| `TestSignIn` | sign-in through the fake issuer; `/v1/me` |
| `TestEnrollmentAndMachinesOnline` | both enrolments (above); both machines listed, online, with an inventory |
| `TestTerminals` | a terminal on each machine, direct and with relay forced (the selected candidate pair checked in each mode): input round trip, resize reaches the PTY, close and reattach to the same shell |
| `TestTerminalSurvivesAgentRestart` | the agent's container restarts; the browser reconnects to the same shell (same PID) |
| `TestControlChannelBlipKeepsTheTerminal` | `edge-agent` restarts (the agents' control channel drops and comes back); the live terminal connection carries on |
| `TestApp` | the test app published by port, direct and relayed: cookie login across a reload, WebSocket echo, SSE past 60 s, 100 MB upload and download byte-exact; then deleted |
| `TestForeignOriginIsRefusedByTheAgent` | a POST and a WebSocket upgrade with a foreign Origin (another site, `null`, another app's origin) are refused by the agent and never reach the app; the app's own origin reaches it rewritten to `http://127.0.0.1:8080` |
| `TestProxyTargetCannotBeChosen` | ADR-0001 #4: paths naming another host and a `Host` header reach only the route's own upstream; a SYN for another app gets `not_found` |
| `TestPeerConnectionReachesOnlyItsOwnApp` | ADR-0001 #6 / ADR-0003 §7: with an app's connection, its own app only; terminals, other machines, fork stream types: the uniform `not_found` |
| `TestSecondAccountGetsUniformNotFound` | bob sees no machine; alice's machine and a nonexistent one get byte-identical 404s for resources, connections and operations |
| `TestControlChannelCannotBeTakenOver` | ADR-0001 #2: forged `auth.response` for machine a → 4001, a control socket with an Origin header refused; machine a stays online with its terminal |
| `TestTURNCredentials` | ADR-0001 #3: no credential without an authorised connection; each lives ≤ 600 s and is per connection; connection requests are rate limited |
| `TestSignOutClosesLiveTerminals` | sign-out: the live terminal closes within seconds, the signaling socket gets 4001, the cookie is dead |
| `TestZZEgress` | no route out; no out-of-topology DNS lookup |

**Browser (Playwright).** Waits for the browser runtime branch; see the
integration report.

## The ratchet

[`known-failing.txt`](known-failing.txt) is the Playwright suite's list of
tests expected to fail; the protocol suite has none: every test must pass.

## Debugging a failure

- `e2e/out/probe.log`: the suite's verbose output.
- `e2e/out/logs/`: the enrolment transcripts, each agent's log (`*-agent.log`),
  the DNS query logs.
- `e2e/out/compose.log`: control plane (debug), edges, coturn, tmux, apps.
- Keep a topology up and poke at it (pick any free /24):

  ```bash
  export E2E_PROJECT=lem-e2e-dbg E2E_NET=172.30.199
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT --profile run build
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT up -d
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT run --rm probe -test.v -test.run 'TestSignIn|TestEnrollment|TestTerminals'
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT --profile run down -v   # always, afterwards
  ```

  A second probe run on a topology kept up reuses the machines it finds
  enrolled. Tests that ask the harness to restart a container need
  `scripts/e2e.sh`.
