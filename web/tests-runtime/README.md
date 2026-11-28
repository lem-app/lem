# Browser runtime harness

The resource-frame runtime (`internal/control/web/`) and the dashboard (`web/dashboard/`), as
built from this checkout, against **fakes**: a fake control plane (`fakecp/`, Node, no packages)
and a fake host (`fakehost/`, Go and pion, with a TURN server and a hostile test app), driven by
Playwright on Chromium, Firefox and WebKit. It covers the ADR-0003 rows that need no real agent.

```bash
scripts/runtime-e2e.sh                                   # every spec; Firefox and WebKit run baseline
RT_ALL_ENGINES=1 scripts/runtime-e2e.sh                  # every spec on every engine
scripts/runtime-mutations.sh                             # each control removed: its spec must fail
scripts/runtime-e2e.sh --project=chromium -g O-08
RT_MUTATE=sw-toplevel-network scripts/runtime-e2e.sh --project=chromium -g O-08   # must fail
```

Its own compose project (`lem-rt`), internal network (`172.30.232.0/24`) and images, so it never
collides with `e2e/` and `scripts/e2e.sh`. No published ports, no bind mounts, certificates made
per run; images are built with network access, the run has none. Output in `out/`.

| Service | What |
|---|---|
| `fakecp` (.10) | `app.lem.test` (dashboard, API, signaling), `a…`/`r…`.`u.lem.test` (label hosts with ADR-0003's headers), `evil.test` and `evil.u.lem.test` (hostile pages); control channel for the host on :8090; logs and hooks under `/__rt/` |
| `fakehost` (.20) | machines `m_alpha` and `m_beta`: pion peers per ADR-0002 §9 (relay-only, `M_host`, `fp_B` against `cnf`, post-DTLS check, stream-0 handshake), the hostile test app, a fake shell, TURN on :3478; logs on :8091 |
| `playwright` (.30) | the specs (`tests/specs/`) |

The fakes are not the control plane or the agent. The fake CP signs nothing (permits are
JWS-shaped, unsigned) and signs in with one redirect; the fake host does not verify permits.
`docs/adr/0003-implementation-notes.md` §D–§E says what the real ones must serve and do; the fake
CP is an executable reference for the headers and host rules.

**Mutations.** `fakecp/mutations.json` lists controls, each as text edits the fake CP applies to
what it serves (runtime files, the unminified dashboard bundle, or a CSP). An edit that matches
nothing stops the fake CP at startup, so a mutation run never silently tests nothing. Each entry
names the spec that must fail with it.

**Hooks.** `POST /__rt/hooks {hooks:[…]}` (per session) makes the fake CP a signaling-only
attacker: `swap-fp-h` replaces the offer's fingerprint; `closed-storm` relays a host close after
every established connection.
