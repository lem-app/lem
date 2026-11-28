# End-to-end harness

The merge gate of [`docs/reorientation/PLAN.md`](../docs/reorientation/PLAN.md): the
real agent and control server, built from this checkout, on a self-contained
Docker network, driven by real browsers. Promoted from the P1-A transport
spike (`~/dev/lem-upstream/spike/p1a`).

```bash
scripts/e2e.sh                                  # everything; non-zero on any unexpected result
scripts/e2e.sh --project=chromium -g terminal   # extra arguments go to `playwright test`
```

The script builds the images (the only step with network access), starts the
topology, checks containment, runs the suite, copies logs and Playwright output
to `e2e/out/` (or `$E2E_OUT`) and tears down containers, network and volumes,
whatever happened. About 100 s with warm images. CI runs the same script
(`.github/workflows/e2e.yml`) on pushes and PRs to `refactor/platform` and
uploads `e2e/out/` when it fails.

Needs Docker with Compose v2, and the subnet `172.30.231.0/24` free.

## Topology

[`compose.yaml`](compose.yaml); every image is a target of [`images/Dockerfile`](images/Dockerfile).

| Service | What | Address |
|---|---|---|
| `certs` | one-shot: a throwaway CA and leaf for `lem.test`, `*.lem.test`, `evil.test`, `turn.test`, into a volume. The CA key is deleted once the leaf is signed; nothing is committed | no network |
| `dns` | dnsmasq, no upstream; `*.lem.test` and `evil.test` → nginx; logs every query | .2 |
| `nginx` | TLS terminator in front of the control server, as upstream's `server_instructions.md` has it; also serves the hostile `evil.test` page | .10 |
| `control` | `cmd/lem-control` and the browser runtime (`internal/control/web`) | .11 |
| `coturn` | TURN with REST credentials; relays only within the subnet | .12 |
| `testapp` | [`testapp/`](testapp/main.go): cookie login, WebSocket echo, SSE, seeded upload/download, `/whoami`; on 8080 and 8081, reached as `app.local` (and `secret.local`, which no listener allows) | .13 |
| `agent-a` | `cmd/lem`: a terminal and the app | .21 |
| `agent-b` | a terminal, the app, a two-target proxy (`app.local:8080,app.local:8081`) and a victim terminal for the eviction test | .22 |
| `agent-untrusted` | a terminal on an agent that was not given the CA | .23 |
| `connector` | [`config/connector.sh`](config/connector.sh): `lem connect` to agent-a's terminal and run one command, once with the CA and once without; results in `/logs/connector-{trusted,untrusted}.log` | .24 |
| `playwright` | the runner, Chromium, Firefox, WebKit | .30 |

Agents verify TLS like any shipped agent (system store, plus
`LEM_CA_FILE`, see [`docs/fork/UPSTREAM.md`](../docs/fork/UPSTREAM.md)); the
trusted ones get `LEM_CA_FILE=/certs/ca.crt`. Each listener is one
`lem serve` process with its own `-home`, logging to
`/logs/<container>-<listener>.log` in a shared volume. The tests read the device
URL from those logs and treat the `Ready` line (printed after the server
acknowledges registration) as "registered".

**Containment.** One `internal` network: no route out. No published ports, no
bind mounts, no Docker socket, no `--privileged`, no host networking;
`scripts/e2e.sh` checks all of that on the containers Docker actually created.
The `egress` tests then check that nothing tried: no connection gets out, and
the DNS log shows no name outside the topology from any server-side container.
Nothing contacts `bitba.ng`: agents run with `-server lem.test`, the control
server with `VERSION_REPOS` empty.

**Browsers.** Chromium and WebKit trust the run's CA (NSS database, system
store). Playwright's Firefox ignores the enterprise policy that would install
it, so Firefox runs with certificate errors overridden and service workers
allowed despite them; the TLS-sensitive tests run in Chromium. Firefox and
WebKit run the baseline; the security and isolation specs run in Chromium.

**Workarounds worth knowing.**

- The TURN host is `turn.test`, not `turn.local`: Chromium's WebRTC never
  allocated on a `.local` TURN server name (the browser resolved it, then sent
  it nothing).
- `dns_search: ["."]`: otherwise Docker copies the host's search domains into
  every container, and every miss is retried as `<name>.<your tailnet>`.
- The agent holds at most ten sessions before authentication, each for two
  minutes if the connector goes quiet. A bare signaling probe that reads an
  offer and leaves takes one, so tests ask for offers sparingly and the
  global setup waits on `Ready` instead.
- Firefox: a device tab's second connection (reload or re-open) gathers no
  local candidates and fails ICE, and `page.reload()` trips an assertion in
  Playwright's Firefox driver. The reload test is `fixme` on Firefox until
  someone finds out which side is at fault.

The upstream Playwright suite imported under `tests/e2e` is not run: it
defaults to the hosted `test.bitba.ng`. It is left untouched (see the prune
candidates in [`docs/fork/UPSTREAM.md`](../docs/fork/UPSTREAM.md)).

## The tests

[`tests/specs/`](tests/specs). Projects in [`playwright.config.ts`](tests/playwright.config.ts):
`protocol` (Node only, speaks signaling like an attacker), `chromium`, `firefox`,
`webkit`, and `egress`, which runs last because it reads what the others left
in the DNS log.

| Spec | What | Today |
|---|---|---|
| `baseline` | a terminal on each agent (echo, resize); the app: load, cookie login across a reload, WebSocket echo, SSE past 60 s, 100 MB up and down byte-exact; the direct path is not TURN; with relay forced the path is TURN and terminal, cookies and WebSocket work | pass |
| `signaling` | ADR-0001 #1 TLS verification (listener and `lem connect`), #2 listener eviction, #3 TURN lifetime, minting to unauthenticated connectors, rate limiting | #1 passes; the rest fail (listed) |
| `security` | #4 target-resolver bypass, #5 content-frame origin check and routing poison, #6 the peer connection reachable from app script, #7 third-party runtime assets | #7 passes; the rest fail (listed) |
| `isolation` | from app script: top page DOM and storage, forged messages to the top page, another machine's cookies/Cache/IndexedDB/storage, registering a service worker | pass (guards) |
| `egress` | no route out; no server-side name lookup outside the topology; the browser's lookups | pass |

ADR-0001 #8 (installer signatures) has no test: there is no installer here yet.

## The ratchet

[`known-failing.txt`](known-failing.txt) lists the tests expected to fail today,
each with its ADR-0001 defect. A run passes only if **exactly** those fail:

- a test **not** listed fails → the run fails (`UNLISTED FAILURES`);
- a listed test **passes** → the run fails (`NOW PASSES: ... remove that line`).
  Remove the line in the change that fixed the defect;
- a listed test fails anywhere but on a `[secure]` assertion (a timeout, a
  broken precondition) → the run fails (`FAILED FOR ANOTHER REASON`). A listed
  test has to fail for the reason it is listed;
- an entry that names no test → the run fails (`STALE ENTRY`), unless the run
  was filtered with `-g`.

How: [`lib/fixtures.ts`](tests/lib/fixtures.ts) marks listed tests
expected-to-fail (`testInfo.fail()`), so Playwright itself fails the run on an
unexpected pass; [`lib/ratchet-reporter.ts`](tests/lib/ratchet-reporter.ts)
prints why and adds the last two checks. There are no retries: a retry would
turn a flaky security assertion into a pass.

Never add a line to turn a red run green. The only test that belongs in the
list is a new security test written to fail before its fix lands.

## Adding a test

1. Put it in the spec it belongs to (or a new `tests/specs/<name>.spec.ts`,
   matched by a project in `playwright.config.ts`), importing `test`,
   `expect` and `SECURE` from `../lib/fixtures.ts`, never from
   `@playwright/test` directly, or the ratchet and the peer-connection hook
   do not apply.
2. Find listeners with `listener('agent-a-app')` (`lib/topology.ts`); open
   them with `openApp` / `openShell` (`lib/browser.ts`). Evaluating in the
   content frame is acting as the app's own script. A new listener goes in
   `compose.yaml` and `ListenerName`/`TRUSTED_LISTENERS`.
3. A security test plants the attack and asserts the **secure** outcome,
   with `SECURE` at the start of that assertion's message. Check
   preconditions with plain assertions, so a broken setup is not mistaken for
   the defect. If it fails today, add it to `known-failing.txt` with its
   defect, and watch the run go green; then remove the line and watch it go
   red.
4. Do not ask a listener for an offer you will not answer more than a few
   times per run (see the ten-session limit above).
5. New files carry the SPDX header (`CLAUDE.md`). `pnpm exec tsc --noEmit`
   runs in the image build, strict.

## Debugging a failure

- `e2e/out/playwright/html/index.html`: the HTML report; each failure has a
  trace (`pnpm exec playwright show-trace <trace.zip>`, or
  trace.playwright.dev), a screenshot and the page's console.
- `e2e/out/playwright/results.json`: machine-readable results.
- `e2e/out/logs/`: every listener's log and the DNS query log.
- `e2e/out/compose.log`: control server (DEBUG), nginx, coturn, agents.
- Keep the topology up and poke at it:

  ```bash
  docker compose -f e2e/compose.yaml up -d
  docker compose -f e2e/compose.yaml run --rm playwright pnpm exec playwright test --project=chromium -g relay
  docker compose -f e2e/compose.yaml exec agent-a sh -c 'cat /logs/agent-a-app.log'
  docker compose -f e2e/compose.yaml down -v      # always, before scripts/e2e.sh again
  ```

  The image copies the specs in, so rebuild after editing them
  (`docker compose -f e2e/compose.yaml build playwright`). The eviction test
  kills `agent-b-victim`, and probes use up pre-authentication slots: bring
  the topology down and up between runs.
