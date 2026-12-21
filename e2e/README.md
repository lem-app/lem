# End-to-end harness

Part of the merge gate: the real control plane and engines, built from this checkout, on a
self-contained Docker network, with machines enrolled through the real flow. Lanes, phases and the
variables that pick them are in [`scripts/e2e.sh`](../scripts/e2e.sh); the topology is
[`compose.yaml`](compose.yaml).

```bash
E2E_LANES="chromium:2/4 probe:1/3" scripts/e2e.sh       # shards (lane:i/n), each its own topology
E2E_CONTROL_CONFIG=control-ttl1m.json LEM_E2E_TURN_MEASURE=1 E2E_PHASES="probe" \
  scripts/e2e.sh -test.run TestTURNExpiry               # 1-minute TURN credentials
LEM_E2E_TURN_ABANDON=1 E2E_PHASES="probe" \
  scripts/e2e.sh -test.run TestRelayAbandoned           # abandoned allocations, ~15 min
```

### Short and full runs

Two tests are long only for their durations and sizes: the SSE stream (`long`) and the test app's
transfer through the relay (`baseline`, and the probe's `TestApp`), which at the harness relay's
~0.5 MB/s takes about 7 minutes a lane at the full size. `E2E_FULL=1` runs them at full size; the
default shortens them. Only durations and sizes depend on it, never which tests or assertions run.

Under CI the Playwright suites retry a failed test once; one that passes only on its retry fails
the run except in the merge queue and on main ([`tests/lib/retry-reporter.ts`](tests/lib/retry-reporter.ts)).

### Adding the machines

Any browser that signs in reaches the machines: no browser is seeded or added. The enroll phase
adds the machines as a person would ([`config/machine-engine.sh`](config/machine-engine.sh)):
machine a runs `lem enroll --cp` on a terminal, and the spec opens the link it shows; b and c
wait for a line, and the spec hands them the token of the Add machine dialog's through a FIFO in
`/logs`, to run with no terminal. A lane without that phase has the probe add the machines
itself, the same two ways.

### Machines

What [`userd/`](userd/main.go), the stand-in for `systemd --user`, does
**not** model, so the harness proves nothing about it:
`StartLimitBurst`/`StartLimitIntervalSec` (systemd stops a unit that crash-loops),
removal of the `RuntimeDirectory` when a unit stops, `NoNewPrivileges`,
`Wants=`/`After=` ordering, `KillMode`, and linger (units outliving the
login session). Those need a real `systemd --user`.

**`lem-proto3` is not a genuine old binary**: only the negotiated version is
old. It reads this checkout's state and sends its inventory, so the control
plane ends its app shares `lost_on_machine`. A real engine without app
sharing would refuse that state (`newer_schema`) and send no inventory, so
its app shares would stay `active`, still refused to guests.

## Terminal measurements

[`scripts/term-bench.sh`](../scripts/term-bench.sh) measures a terminal end to end on this
topology: keystroke to echo, a program's cursor position query answered, megabytes a second to
the browser with the machine's CPU time and the bytes on the wire, attach and reattach, and
memory a terminal. It is not part of the gate or of CI and asserts nothing; the figures are of
the machine it runs on, so they compare only with a run on the same machine.

```bash
scripts/term-bench.sh --wait                      # every section, once the machine is quiet
TERM_BENCH_ONLY="key query" scripts/term-bench.sh # some sections
scripts/term-bench.sh --relay                     # keys, queries and throughput through the relay
```

It reaches a terminal only through the dashboard, the terminal frame
([`tests/bench/`](tests/bench/term.bench.ts)) and a program run in the terminal
([`termload/`](termload/main.go)). The report
(`e2e/bench-out/playwright-bench/term-bench/report.md`, or under `TERM_BENCH_OUT`) says what
starts and stops each clock, how many runs were thrown away and kept, and the load the machine
was under just before the first section. The sizes (`TERM_BENCH_MB`, `TERM_BENCH_TERMINALS` and
the others the script's header lists) have bounds, and a size outside them is refused.

The query figure is of the machine's terminal holder, not of the path to the browser: the holder
answers a program's cursor position request itself, so the figure is the same direct and relayed.

What it does not measure: the time from the frame's paint to light on a display (the browser is
headless); packet loss; more than one browser on a terminal. The browser, the engine and the
terminal holder share one host, so no figure includes a network.

## Opening measurements

[`scripts/open-bench.sh`](../scripts/open-bench.sh) measures what a person waits for between a
click and a usable screen, phase by phase: the dashboard to its machine list, a terminal to its
prompt (direct, and relayed when there is no direct path), one with a full scrollback, an app,
and many terminals after a sleep. It runs at round trips of 0, 40 and 150 ms, on machine c: its
router, and `nat.sh toward` in the edge's and coturn's namespaces, hold the packets. Like the
terminal measurements it asserts nothing and is in no gate, and its figures compare only with a
run on the same machine.

```bash
scripts/open-bench.sh                                                # all of it, about 50 minutes
OPEN_BENCH_ONLY=terminal OPEN_BENCH_RTTS=150 scripts/open-bench.sh   # one section, one round trip
```

The control plane's limits on new connections pace it. What it does not measure: DNS, lost
packets, a narrow link, a real sleep (it closes the signalling socket and cuts the media paths
instead).

## What the browser suite does not prove

- **Firefox certificates.** Playwright's Firefox cannot be made to trust the
  run's CA, so it runs with `ignoreHTTPSErrors`: Firefox proves nothing about
  certificate handling (Chromium and WebKit trust the run's CA and check it).
- **Firefox service workers** run under `dom.serviceWorkers.testing.enabled`
  (needed with certificate errors overridden): their behaviour is shown only
  under that testing preference.
- **Private windows, iOS and Brave are by hand.** The stricter modes are
  automated where a browser can be put in the mode here (Chromium with third-party cookies
  blocked, Firefox strict); every Chromium and WebKit context is already an
  off-the-record one. Safari on iOS and macOS with ITP as shipped, Firefox's
  and Safari's private windows and Brave are checked by hand
  ([`docs/operations/frame-domain.md`](../docs/operations/frame-domain.md)).
- **Own tabs on WebKit.** The `own-tabs` browser tests are skipped on the
  webkit lane; the probe's `TestOwnTabs` covers the protocol side.
- **Firefox speculation is off** (DNS prefetch, the predictor, speculative
  connections): it resolved the `support.mozilla.org` links on its own error
  pages. That suppresses only lookups the browser makes ahead of a click; every
  request a page actually makes still resolves and is logged, and Chromium and
  WebKit run without such preferences.

## Disk

Run every script from inside your own worktree: the checkout id behind image tags, project names
and `--mine` comes from the directory you run in, not from where the script lives.
`scripts/e2e-clean.sh` without `--mine` or `--stale` removes every checkout's leftovers: with others
at work, use `--dry-run` only. `scripts/gate.sh` keeps its logs in `/tmp/lem-gate-<id>.*`: read only
your own.

## Debugging a failure

- `e2e/out/<lane>.log`: a lane's output; `e2e/out/<lane>/<phase>.log`: each
  phase's; `e2e/out/<lane>/playwright-<phase>/`: Playwright's traces,
  screenshots and the HTML report of failed tests.
- `e2e/out/<lane>/logs/`: the enrolment transcripts, each engine's log (`*-engine.log`),
  the DNS query logs.
- `e2e/out/<lane>/compose.log`: control plane (debug), edges, coturn, the machines, apps.
- Keep a topology up and poke at it (pick any free /24):

  ```bash
  export E2E_PROJECT=lem-e2e-dbg E2E_NET=172.30.199 E2E_TAG=dbg-$USER   # a tag no run uses
  set -a; . deploy/pins.env; set +a                                     # COTURN_IMAGE
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT --profile run build --builder lem
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT up -d
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT run --rm playwright pnpm exec playwright test --project=enroll
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT run --rm playwright pnpm exec playwright test --project=chromium -g 'whatever the app registers'
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT run --rm probe -test.v -test.run 'TestSignIn|TestTerminals'
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT --profile run down -v   # always, afterwards
  ```

  A second probe run on a topology kept up reuses the machines it finds
  enrolled. Tests that ask the harness to restart a container need
  `scripts/e2e.sh`.
