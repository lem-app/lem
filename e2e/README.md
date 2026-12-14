# End-to-end harness

Part of the merge gate: the
real control plane and engines, built from this checkout, on a self-contained
Docker network, with machines enrolled through the real flow. Lanes, phases
and the variables that pick them are in [`scripts/e2e.sh`](../scripts/e2e.sh);
the topology is [`compose.yaml`](compose.yaml).

```bash
scripts/e2e.sh                                          # everything (six lanes, short run); non-zero on any failure
E2E_FULL=1 scripts/e2e.sh                               # the full run, as on pushes to the trunk
E2E_LANES="chromium probe" scripts/e2e.sh               # some lanes
E2E_LANES="chromium:2/4 probe:1/3" scripts/e2e.sh       # shards (lane:i/n), each its own topology:
                                                        # Playwright's shard of the browser suite and a
                                                        # share of the probe's tests (every test in one
                                                        # shard); the first Chromium shard does the revoke
E2E_PHASES="enroll browsers" E2E_PROJECTS=chromium scripts/e2e.sh   # one topology: some phases, one browser
PW_ARGS="-g 'whatever the app registers'" E2E_PHASES="enroll browsers" E2E_PROJECTS=chromium scripts/e2e.sh   # PW_ARGS: browsers phase only
E2E_PHASES="probe" scripts/e2e.sh -test.run 'TestTerminals'         # extra arguments go to the probe
E2E_CONTROL_CONFIG=control-ttl1m.json LEM_E2E_TURN_MEASURE=1 E2E_PHASES="probe" \
  scripts/e2e.sh -test.run TestTURNExpiry                           # 1-minute TURN credentials
LEM_E2E_TURN_ABANDON=1 E2E_PHASES="probe" \
  scripts/e2e.sh -test.run TestRelayAbandoned                       # abandoned allocations, ~15 min
```

### Short and full runs

Two tests are long only for their durations and sizes: the 10-minute SSE
stream (`long`) and the test app's 100 MB each way through the relay
(`baseline`, and the probe's `TestApp`), which at the harness relay's
~0.5 MB/s takes about 7 minutes per lane. **`E2E_FULL=1`** runs them at
those sizes; without it, the default, that stream runs 90 s (past the
60 s idle timeouts it crosses, beside the same 2 GB download) and 10 MB go
through the relay each way (direct transfers stay 100 MB). The assertions
are the same in both: only durations and sizes depend on `E2E_FULL`, never
which tests or assertions run.

**Retries.** With `CI` set, the Playwright suites, this one and
`web/tests-runtime`, retry a failed test once; locally there are no retries.
A test that passed only on its retry fails the run
([`tests/lib/retry-reporter.ts`](tests/lib/retry-reporter.ts)); in the merge
queue and on main's push runs it is reported instead, not fatal.

### Machines

What [`userd/`](userd/main.go), the stand-in for `systemd --user`, does
**not** model, so the harness proves nothing about it:
`StartLimitBurst`/`StartLimitIntervalSec` (systemd stops a unit that crash-loops),
removal of the `RuntimeDirectory` when a unit stops, `NoNewPrivileges`,
`Wants=`/`After=` ordering, `KillMode`, and linger (units outliving the
login session). Those need a real `systemd --user`.

**`lem-proto3` is not a genuine old binary**: only the negotiated version is
old. It still reads this checkout's state, app shares included (schema 3),
and sends its inventory, so the control plane reconciles it and ends its app
shares `lost_on_machine`. A real engine from before sharing apps would open
that state as `newer_schema`, refuse everything and send no inventory, so
its app shares would stay `active` (still refused: every guest gate checks
the session's version). "Ends `lost_on_machine`" describes `lem-proto3`, not
a real downgrade.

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

Per-checkout images are not removed by anything automatic: before a worktree
is removed, run `scripts/e2e-clean.sh --mine --yes` in it, and `--stale`
clears what removed worktrees left. `scripts/e2e-clean.sh` without `--mine` or
`--stale` removes every checkout's leftovers: with others at work, use
`--dry-run` only.

Run every script from inside your own worktree: the checkout id behind image
tags, project names and `--mine` comes from the directory you run in, not
from where the script lives. `scripts/gate.sh` keeps its logs in
`/tmp/lem-gate-<id>.*`: read only your own.

The harness tests are one file per section in `scripts/test/harness/`
(`NN-<name>.sh`, shared fakes and helpers in `lib.sh`). A new guard goes in a
new numbered file, not appended to an existing one, so pull requests adding
guards do not conflict.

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
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT run --rm playwright pnpm exec playwright test --project=chromium -g 'whatever the app registers'
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT run --rm probe -test.v -test.run 'TestSignIn|TestTerminals'
  docker compose -f e2e/compose.yaml -p $E2E_PROJECT --profile run down -v   # always, afterwards
  ```

  A second probe run on a topology kept up reuses the machines it finds
  enrolled. Tests that ask the harness to restart a container need
  `scripts/e2e.sh`.
