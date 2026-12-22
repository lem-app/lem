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

### Lock

The `lock` lane runs the `lock-*` specs on machines of its own, since a machine under Lock refuses
every other spec's browsers. Its control plane is configured as staging
([`config/control-lock.json`](config/control-lock.json)), where alone the dashboard offers Lock.
[`tests/lib/passkeys.ts`](tests/lib/passkeys.ts) is a person's device with its passkeys: a refused
touch, a synced copy on a second device, a lost one. [`tests/lib/lock.ts`](tests/lib/lock.ts) runs
`lem lock status` and `lem unlock` at a machine, through `scripts/e2e.sh` and
[`config/lock-cli.sh`](config/lock-cli.sh).

Each journey (`lock-journeys`) has an account of its own, with the three machines added to it anew, so
none fails for what the one before it asked of the control plane; the log says how much one person's
browsers asked in a minute. The lane is red unless every one of its tests ran and passed
(`lock_lane_ok` in `scripts/e2e.sh`), and says in one line of the job summary what was skipped and why.
On GitHub it runs in two parts (`lock:1/2`, `lock:2/2`).

Pictures of the screens a spec passes through, at 320 and 1280 px, are in
`playwright-browsers/lock-screens/` under the lane's folder in `e2e/out/`, and in a run on GitHub in
the artifacts `lock-screens-…`. They are for a person to judge the layout by; no test reads them.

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
- **Passkeys are Chromium's alone.** Neither WebKit nor Firefox has a virtual authenticator here, so
  Lock is not proven on either: that Safari and Firefox make and use the passkey, hand back its user
  ID, and allow the second touch without another press. Nor are real password managers, their sync,
  a security key or a phone scanned from another computer: by hand, on devices.
- **A lying control plane.** The one here is honest. What it could do to Lock is tested in the
  dashboard's unit tests and the engine's: among them, a machine that is said to be off Lock and is
  in truth still locked. Nor does any test here wait for a pass to end.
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
