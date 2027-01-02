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
the run, except in the merge queue, on a push to main and in main's nightly run, which report it
([`tests/lib/retry-reporter.ts`](tests/lib/retry-reporter.ts)).

### Relay allocations

A test ends once the relay holds none of its allocations ([`tests/lib/leave.ts`](tests/lib/leave.ts)): its
pages close while their browser still runs, and one still held 30 s later fails the test that left
it. A cut of machine c's network explains what c held as it began or took while it lasted, and
nothing else: that is waited for 5 s. Either way what is left is cancelled at coturn
([`config/relay-cancel.sh`](config/relay-cancel.sh)), so the next test never counts it.

### Adding the machines

Any browser that signs in reaches the machines: no browser is seeded or added. The enroll phase
adds the machines as a person would ([`config/machine-engine.sh`](config/machine-engine.sh)):
machine a runs `lem enroll --cp` on a terminal, and the spec opens the link it shows; b and c
wait for a line, and the spec hands them the token of the Add machine dialog's through a FIFO in
`/logs`, to run with no terminal. A lane without that phase has the probe add the machines
itself, the same two ways.

### Lock

The `lock` lane runs the `lock-*` specs on machines of its own, since a machine under Lock refuses
every other spec's browsers. Its control plane alone offers Lock
([`config/control-lock.json`](config/control-lock.json)).
[`tests/lib/passkeys.ts`](tests/lib/passkeys.ts) is a person's device with its passkeys: a refused
touch, a synced copy on a second device, a lost one, a phone beside the computer. [`tests/lib/lock.ts`](tests/lib/lock.ts) runs
`lem lock status` and `lem lock off` at a machine, through `scripts/e2e.sh` and
[`config/lock-cli.sh`](config/lock-cli.sh).

A lock from before passkeys had names is made by [`oldlock/`](oldlock/main.go), as no page makes one any
more, and put on each machine as its engine would keep it. `lem-proto12` is this checkout's engine without
the control version that names came with, and `lem-proto15` the one without the control plane's copy of a
lock; as with `lem-proto3` below, only the negotiated version is old. `lem-proto16` and `lem-control-proto16`
are the two from before machines reached each other, and `lem-control-lies` is a control plane that says every
machine is in its owner's network, and shows an older signed list again. Three journeys run these control planes, and put back what ships; every test of
the lane checks that it met the control plane that ships.

Each journey (`lock-journeys`) has an account of its own, with the three machines added to it anew, so
none fails for what the one before it asked of the control plane; the log says how much one person's
browsers asked in a minute. The lane is red unless every one of its tests ran and passed
(`lock_lane_ok` in `scripts/e2e.sh`).
It runs in six parts for time, `E2E_LANES="lock:1/6 lock:2/6 lock:3/6 lock:4/6 lock:5/6 lock:6/6"`, three to a runner on GitHub.

Pictures of the screens a spec passes through, at 320 or 360 px up to 1280 px, are in
`playwright-browsers/lock-screens/` in the lane's output, and in a run on GitHub in
the artifacts `lock-screens-…`. They are for a person to judge the layout by; no test reads them.

### Agent sessions

The Agent view is on for every account, so every page asks for the lists of its machines' sessions beside
what its spec does. No agent is installed: `config/agent.sh`, run in a
terminal, tells the engine what Claude Code's plugin would.

### One machine to another

The lanes' own machines do this in the Lock lane (`lock-journeys`). With Lock off it is `machines.spec.ts`'s, which
runs a control plane and two engines of its own beside its browser, in the probe's binary
([`probe/machines_browser_test.go`](probe/machines_browser_test.go)).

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
memory a terminal. Its header has the options. The figures are of the machine it runs on, so they compare only with
a run on the same machine. The report says what starts and stops each clock, how many runs were
thrown away and kept, and the load the machine was under just before the first section.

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
- **A lying control plane,** but for one thing: `lem-control-lies` tells machines that every other is in the network, and
  gives them an older signed list again. What else it could do to Lock is tested in the dashboard's unit tests and
  the engine's. Nor does any test here wait for a pass to end.
- **Firefox speculation is off** (DNS prefetch, the predictor, speculative
  connections): it resolved the `support.mozilla.org` links on its own error
  pages. That suppresses only lookups the browser makes ahead of a click; every
  request a page actually makes still resolves and is logged, and Chromium and
  WebKit run without such preferences.

## Several checkouts

Run every script from inside your own worktree: the checkout id behind image tags, project names
and `--mine` comes from the directory you run in, not from where the script lives.
`scripts/e2e-clean.sh` without `--mine` or `--stale` removes every checkout's leftovers.

## Debugging a failure

- `e2e/out/<lane>.log`: a lane's output; `e2e/out/<lane>/<phase>.log`: each
  phase's; `e2e/out/<lane>/playwright-<phase>/`: Playwright's traces,
  screenshots and the HTML report of failed tests.
- `e2e/out/<lane>/logs/`: the enrolment transcripts, each engine's log (`*-engine.log`),
  the DNS query logs.
- `e2e/out/<lane>/compose.log`: control plane (debug), edges, coturn, the machines, apps.
- Keep a topology up and poke at it (pick any free /24):

  ```bash
  export E2E_PROJECT=lem-e2e-dbg E2E_NET=10.48.199 E2E_TAG=dbg-$USER   # a tag no run uses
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
