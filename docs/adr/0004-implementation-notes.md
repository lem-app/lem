# ADR-0004 implementation notes: the agent's resource side

What `internal/agent/resources/...` (branch `feat/agent-resources`) reads differently from,
or adds to, ADR-0004 revision 2 and the wire contract (`docs/protocol/messages.md`). Where the
two disagree on a message shape, the wire contract wins. Each item says what the code does;
items marked **[amend]** propose a change to the ADR text.

Package layout: `resource` (model, IDs, §7 errors), `provider` (interfaces), `tmux` (terminal
provider, unit templates), `attach` (§4.1.3 adapter over the fork's `ShellHandler`),
`loopback` (app upstream, dial guard), `state` (`state.json`, journal), and the façade
`resources` (`Manager`, see its package doc for the wiring).

## A. Interfaces

**A1. `Observe` takes what was recorded.** §4.1 gives `Observe(ctx, ids []string)`, but the
positive-evidence rules (§4.1.2) compare the boot ID, server PID and start time with the values
recorded at creation, which only the agent has. The code takes
`recorded map[id]TerminalLocal`; the IDs are its keys. **[amend]**

**A2. `Adopt` is part of `TerminalProvider`.** State-loss adoption (§8) and the restart rule for an
interrupted `terminal.create` (§3.4) both need the local facts of a surviving session (its first
pane as the initial pane, the server identity). The ADR names the behaviour but no method.
**[amend]**

**A3. `Create` returns the local facts.** `TerminalStatus.Local` (`json:"-"`) carries the session
name, initial pane, server PID and start time, and boot ID for the agent to persist; §3.2 lists
them only as a comment.

**A4. The façade takes a `Lease` for streams and a `Grant` for operations,** as §6.3's
`AdmitStream`/`AdmitOp` do. Operation grants are checked for expiry against CP time, so the
manager is given `PermitVerifier.CPNow` (ADR-0002 note C5: `NotAfter` is CP time).

**A5. `ApplyOperation` takes the request bytes as well as the verified document.** Idempotency
compares the agent's own `RequestHash` of the exact bytes (§3.4); `OperationRequest` does not
carry it. The bytes must be the ones given to `ForOperationRequest`.

## B. tmux

**B1. Output format.** §4.1.2 writes the observe format with tabs. tmux prints a tab as `_` when
its client has no UTF-8 locale (the fork's share bug, `docs/fork/UPSTREAM.md`); the test
`TestTmuxTabsWithoutUTF8Locale` shows it on the image's tmux 3.3a. Lem's formats separate fields
with `|`, start each line with a fixed tag, and put the session name (the only free text) last,
and every client also runs with `-u`. `TestObserveFormatSurvivesNoLocale` parses the same output
with and without a locale and without `-u`. **[amend]**

**B2. "One tmux call" is one client invocation of two commands:** `display-message -p` for the
server PID and start time, then `list-panes -a`. On a server with no sessions `list-panes -a`
fails with `no current target` and prints nothing, so without the first command the PID, which
the absent-with-same-PID rule needs, is unknown. The code treats that error, with the server line
present, as "no sessions". `start_time` is part of the server identity as §4.1.2 says.

**B3. `exit-empty off` in `tmux.conf`.** Not in the §4.1.1 list. Without it a server whose last
session ends may exit with status 0, which `Restart=on-failure` does not restart, and every later
`terminal.create` is unavailable. (tmux 3.3a under `-D` kept running in a quick check, but the
option documents the intent and costs nothing.) **[amend]**

**B4. Paths the ADR leaves open.** `<lem>/tmux.conf` is `%E/lem/tmux.conf`
(`$XDG_CONFIG_HOME/lem`). The unit files are templates under `internal/agent/resources/tmux/units/`
(embedded as `tmux.Units`), with `@TMUX_BIN@` and `@LEM_BIN@` for the installer to fill in; the
agent's `ExecStart` is `@LEM_BIN@ agent run`, the P5 CLI name.

**B5. A pane can be dead before tmux has its status.** On tmux 3.3a in the test container,
`pane_dead` is 1 while `pane_dead_status` and `pane_dead_signal` are both empty, sometimes for
seconds. Acting on that would kill the session and lose the exit code, so a dead initial pane
without either is left alone for one pass (`Classify`'s `seenDead`). On the next pass it is
handled as dead, with `ExitCode` nil. This is not in the ADR. **[amend]**

**B6. Exit code beside live panes.** When the initial pane is dead and other panes are still live,
its code is recorded in `ExitCode` while the terminal stays `running`, and the pane is killed.

**B7. `Attach` checks the session** with `has-session -t =lem-<id>`. An absent session is
`unavailable` ("terminal session is not running"), the step-6 code. The reconciler then settles
the state.

**B8. Passwd lookup.** `getpwuid(3)` is read through `getent passwd <uid>` (so NSS sources count,
without cgo), falling back to `/etc/passwd`. The home directory comes from the same entry.

**B9. T8 cannot be written as stated.** Terminal IDs are fixed-length ULIDs, so a valid ID is
never a prefix of another one. The test plants a raw session `lem-<id>X` and checks that
`Stop(<id>)` leaves it alone and that `Attach` does not prefix-match it.

## C. Apps

**C1. A pinned UID with no matching row refuses the dial.** §4.2 does not say what happens when a
UID is pinned and no listener row matches. The guard refuses before connect (`not_listening`,
reported as unavailable or unreachable) rather than connect to something it cannot attribute. A
Docker DNAT target needs the `none` pin.

**C2. Approval cases left open.** If `listener_uid: U` is sent and a connect succeeds with no
matching row, the result is `foreign_listener` with `listener: "none"`. With ambiguous rows
(`SO_REUSEPORT`, different UIDs), `foreign_listener` carries no `listener`, because no single UID
can be approved.

**C3. Origin versus Host.** §6.3 forwards the browser's `origin` (the resource origin) on a
WebSocket open, while `Host` is the literal upstream. An upstream that checks Origin against Host
refuses the upgrade: gorilla's default `CheckOrigin` does, and so may dev servers' HMR sockets. The
test sets `CheckOrigin` explicitly. Whether the agent should rewrite Origin is for ADR-0003 and the
first real-app test (PLAN P4), not this code. **Flag.**

**C4. X-Forwarded-For.** It is "kept" from the fork as follows: set from a client IP the
integration passes to `OpenAppStream` (for example the ICE remote address), and otherwise removed.
The browser's value is never forwarded.

**C5. One HTTP transport per app,** shared by its streams, so connections are pooled. The guard
runs on each new dial, and a pooled connection is reused only while the app exists: `app.delete`
closes the idle connections and every stream.

**C6. Framing is the integration task's.** The fork's HTTP and WebSocket handlers interleave SWSP
framing with the probe, rebind, dynamic-target and Service-Worker header logic that §4.2 deletes,
so they do not sit cleanly behind the façade. `loopback.Upstream` offers `RoundTrip` (an
`http.RoundTripper` that follows nothing) and `DialWebSocket`.

## D. Operations and state

**D1. A create that never became a terminal leaves no row.** If `terminal.create` fails with
`invalid_argument` (cwd) or `unsupported` (no tmux, no user manager), the `starting` row written
ahead is removed in the final write, not kept as `failed` for 30 days. Any other failure (internal,
unavailable) leaves the row `failed`, as §5 says.

**D2. Early failures are persisted operations.** Invalid args, `busy` and `too_large` are recorded
as failed operations under their key, so the same key returns the same failure (T24). A resend
with a new key re-runs. `idempotency_mismatch` is not recorded, since the key is already taken.

**D3. No `queued` state in practice.** Alpha operations run synchronously, so the accept callback
reports `running`. The restart rule still fails any `queued` operation as interrupted.

**D4. Busy carries the active operation** in `Error.ActiveOp`. The wire `op_error` has no member
for it, so it stays local. **[amend wire or ADR]**

**D5. Restart reconciliation can wait for tmux.** If tmux is unreachable at start, the pending
terminal operations cannot be checked. New operations are then refused as unavailable ("agent is
reconciling") until a reconciler pass completes the check.

**D6. `state_lost` is reported for one agent run.** `hello.degraded:"state_lost"` comes from the
`Opened` result of the run that found the loss. It is not persisted, because the new `state_id`
already tells the control plane.

**D7. Degraded (`newer_schema`).**
- `hello.state_id` must be an `id16`, but the newer file's ID cannot be read safely, so `Hello`
  returns a fresh random one with `degraded:"newer_schema"`.
- `ResourceExists` answers true for any well-formed ID, so a stream reaches the façade and gets
  `state_unavailable` (T29) instead of a verifier `resource` rejection.
- The policy epoch and revocations are unknown in this state, so `PolicyEpochMax` reads as the
  maximum and `Revoked` as true, and the verifier accepts nothing.

**D8. Revocation retention.** §6.2 prunes on `not_after`. The code stores
`not_after = cp_now + protocol.RevocationRetention` (180 s, ADR-0002 note B14), because a
`policy.revoke` may name a permit the agent has never seen.

**D9. Rows and fields.**
- `state.json` stores each operation's `Error.Detail` locally; it never reaches a control message.
- Ended terminals carry `ended_at` for the 30-day retention.
- Inventory clamps `exit_code` to 0..255 and `attached` to the wire's 0..64.
- Labels follow the wire `label` format, which also refuses bidi and invisible characters.

**D10. `hello.capabilities` includes a `host` provider** with `host.linger` when
`/var/lib/systemd/linger/<user>` exists (§11). The wire contract lists the capability; ADR-0004 §4
does not.

## E. Tests

**E1. Where the T-rows are.**
- In-package, against a real tmux on a private socket as uid 10001, or against loopback sockets:
  T1, T2, T3, T6, T7, T8, T11, T12, T16, T17, T19, T20, T21, T24, T25, T26, T27, T29, T30, T31,
  T35 and T38.
- Run here at process level, with an ⊕ part left: T4 (agent restart: same shell PID, attachable),
  T5, T9, T10 (with the unit's own `ExecStart`), T13 (tmux client counts), T14/T15 (journal,
  `state.json` and encoded control messages) and T32 (lease end).
- T18 uses a fake `/proc` root to stand in for a second UID, over real listeners. The real
  second-UID run is ⊕.

**E2. Left to the transport and integration tasks.**
- T22's SYN routing: a SYN without `type` reaching the app wrapper.
- T23: no TCP listener and no mDNS socket in the running agent.
- T33: message caps and version on the control channel.
- T34: `inventory.ack` changes nothing. The façade has no inbound inventory method at all.
- T36's process exit (`CheckDir` returns the error).
- T37: control-plane contract.
- The ⊕ runs under a real user manager, including `journalctl --user` for T14 and
  `policy.revoke` → `PolicyChanged` → `Lease.Done()` for T32.

**E3. Mutation runs.** Each control was removed on its own, the named test was run in the test
image, and it failed every time; the source was then restored. The driver was a scratch script,
not committed. Here is what each run showed:

| # | Control removed | Test | Failure observed |
|---|---|---|---|
| M1 | `-N` in `ClientArgs` | T9 | `create with no server` succeeded: the agent started a server |
| M2 | `=` in session targets | T8 | `Stop(<id>)` killed `lem-<id>X` |
| M3 | resolved-cwd check | T11 | a symlink to a `#(…)` directory accepted |
| M4 | `#` in `ValidateLabel` | T12 | `has#hash` accepted |
| M5 | owner check (step 2) | T3 | principal B attached |
| M6 | kind check (step 5) | T2 | `trm` SYN naming `app_…` reached the provider (`invalid_argument`, not `not_found`) |
| M7 | literal loopback set | T17 | dial to a tampered `127.0.0.2` row connected |
| M8 | address:port equality | T17 | re-pointed port connected |
| M9 | dual-stack precedence level | T18 | `[::]:P` not matched for `127.0.0.1:P` |
| M10 | pinned-UID comparison | T18 | foreign listener connected |
| M11 | schema peek | T29 | newer-schema file renamed aside as corrupt |
| M12 | `fchmod` of the temp file | T30 | pre-existing tmp stayed 0644 |
| M13 | swap after rename | T30 | in-memory state swapped despite a failed rename |
| M14 | idempotency hash compare | T24 | same key with other args returned the old operation |
| M15 | `busy` | T27 | a second operation ran concurrently on the same terminal |
| M16 | live-pane rule | T7 | initial shell's exit ended a session with a live split |
| M17 | FIN→reset (`OnReset`+`Close`) | T13 | tmux client still attached after 1 s |
| M18 | persisted revocation lookup | T31 | revoked permit accepted after restart |
| M19 | transient ≠ lost | T6 | `ECONNREFUSED` made a terminal `lost` |
| M20 | `X-Lem-*`/`X-Forwarded-*` strip | T21 | upstream received `X-Lem-Token` |
| M21 | reconcile-before-fail | T26 | a created session's operation became `interrupted` |
| M22 | scope check (step 3) | T1 | a terminal outside the grant was attachable |
