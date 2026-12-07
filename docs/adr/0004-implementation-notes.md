# ADR-0004 implementation notes: the engine's resource side

What `internal/engine/resources/...` (branch `feat/agent-resources`) reads differently from,
or adds to, ADR-0004 revision 2 and the wire contract (`docs/protocol/messages.md`). Where the
two disagree on a message shape, the wire contract wins. Each item says what the code does;
items marked **[amend]** propose a change to the ADR text.

Package layout: `resource` (model, IDs, §7 errors), `provider` (interfaces), `state`
(`state.json`, journal), and the façade `resources` (`Manager`, see its package doc for the
wiring). Since review 1 (F9) the providers are internal and cannot be imported from outside:
`internal/tmux` (terminal provider, unit templates), `internal/attach` (§4.1.3 adapter over the
fork's `ShellHandler`) and `internal/loopback` (app upstream, dial guard).

## A. Interfaces

**A1. `Observe` takes what was recorded.** §4.1 gives `Observe(ctx, ids []string)`, but the
positive-evidence rules (§4.1.2) compare the boot ID, server PID and start time with the values
recorded at creation, which only the engine has. The code takes
`recorded map[id]TerminalLocal`; the IDs are its keys. **[amend]**

**A2. `Adopt` is part of `TerminalProvider`.** State-loss adoption (§8) and the restart rule for an
interrupted `terminal.create` (§3.4) both need the local facts of a surviving session (its first
pane as the initial pane, the server identity). The ADR names the behaviour but no method.
**[amend]**

**A3. `Create` returns the local facts.** `TerminalStatus.Local` (`json:"-"`) carries the session
name, initial pane, server PID and start time, and boot ID for the engine to persist; §3.2 lists
them only as a comment.

**A4. The façade takes a `Lease` for streams and a `Grant` for operations,** as §6.3's
`AdmitStream`/`AdmitOp` do. Operation grants are checked for expiry against CP time, so the
manager is given `PermitVerifier.CPNow` (ADR-0002 note C5: `NotAfter` is CP time).

**A5. `ApplyOperation` takes the request bytes as well as the verified document.** Idempotency
compares the engine's own `RequestHash` of the exact bytes (§3.4); `OperationRequest` does not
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
(`$XDG_CONFIG_HOME/lem`). The unit files are templates under `internal/engine/resources/internal/tmux/units/`
(embedded as `tmux.Units`), with `@TMUX_BIN@` and `@LEM_BIN@` for the installer to fill in; the
engine's `ExecStart` is `@LEM_BIN@ engine run`, the P5 CLI name.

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
test sets `CheckOrigin` explicitly. Whether the engine should rewrite Origin is for ADR-0003 and the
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

**D2. Early failures are persisted operations.** Invalid args, `busy`, `too_large` and `name_taken` (H1) are recorded
as failed operations under their key, so the same key returns the same failure (T24). A resend
with a new key re-runs. `idempotency_mismatch` is not recorded, since the key is already taken.

**D3. No `queued` state in practice.** Alpha operations run synchronously, so the accept callback
reports `running`. The restart rule still fails any `queued` operation as interrupted.

**D4. Busy carries the active operation** in `Error.ActiveOp`. The wire `op_error` has no member
for it, so it stays local. **[amend wire or ADR]**

**D5. Restart reconciliation can wait for tmux.** If tmux is unreachable at start, the pending
terminal operations cannot be checked. New operations are then refused as unavailable ("engine is
reconciling") until a reconciler pass completes the check.

**D6. `state_lost` is reported for one engine run.** `hello.degraded:"state_lost"` comes from the
`Opened` result of the run that found the loss. It is not persisted, because the new `state_id`
already tells the control plane.
*Amended 2026-12-06:* enrollment of a new machine writes the first `state.json` (empty, schema 1,
`state.Create`) before `enrollment.json`, unless one is there. Before, enrollment wrote none, so
every new machine's first run reported `state_lost`, and the control plane ended a deleted app's
shares `lost_on_machine` instead of `resource_gone` for that whole session (ADR-0013 §5.1). The
engine's rule is unchanged: enrolled and `state.json` missing is state loss, never a first run. A
replacement (ADR-0002 §11) still writes none: its first run has lost the replaced machine's state.

**D7. Degraded (`newer_schema`).**
- *Replaced by F8.* `hello.state_id` is the newer file's own `state_id`, peeked like the schema.
  (This used to be a fresh random ID on every `hello`, which made each reconnect look like state
  loss.)
- `ResourceExists` answers true for any well-formed ID, so a stream reaches the façade and gets
  `state_unavailable` (T29) instead of a verifier `resource` rejection.
- The policy epoch and revocations are unknown in this state, so `PolicyEpochMax` reads as the
  maximum and `Revoked` as true, and the verifier accepts nothing.

**D8. Revocation retention.** §6.2 prunes on `not_after`. The code stores
`not_after = cp_now + protocol.RevocationRetention` (180 s, ADR-0002 note B14), because a
`policy.revoke` may name a permit the engine has never seen.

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
- Run here at process level, with an ⊕ part left: T4 (engine restart: same shell PID, attachable),
  T5, T9, T10 (with the unit's own `ExecStart`), T13 (tmux client counts), T14/T15 (journal,
  `state.json` and encoded control messages) and T32 (lease end).
- T18 uses a fake `/proc` root to stand in for a second UID, over real listeners. The real
  second-UID run is ⊕.

**E2. Left to the transport and integration tasks.**
- T22's SYN routing: a SYN without `type` reaching the app wrapper.
- T23: no TCP listener and no mDNS socket in the running engine.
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
| M1 | `-N` in `ClientArgs` | T9 | `create with no server` succeeded: the engine started a server |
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

## F. Review 1 (`agent-resources-review-1.md`) and the architect's ruling

ADR-0004's text now matches A1/A2, B1, B3, B5 and C1, each amended in its own commit. D7 is
replaced by F8.

**F1. `app.delete` closes every stream (S1).**
- `closeStreams` marks the resource gone under the stream lock. `register` and `transport` refuse a
  gone resource (the new stream is closed and the open gets `not_found`) and never re-create its
  transport. `terminal.stop` marks it the same way.
- Tests:
  - `TestS1DeleteRacesStreamOpen`, the reviewer's race: 40 cycles, 6 openers during each delete.
    It now ends with zero surviving streams and zero leaked transports.
  - `TestS1AdmittedBeforeDeleteRegisteredAfter` pins the window deterministically.

**F2. Resends of finished operations (S2). The contract.**
- **Façade.** `ApplyOperation` looks up (principal, key) right after §6.3 steps 1–4 and before
  step 5. A resend whose RequestHash matches gets the existing operation back; a different hash
  gets `idempotency_mismatch`. Step 5 now also requires the resource to be active, as §6.3 says,
  so a new `terminal.stop` on an ended terminal is `not_found`.
- **Verifier.** It has a new optional hook, `VerifierConfig.Replay` (`OperationReplay`).
  - It is consulted only for an operation permit whose resource `ResourceExists` denies.
  - It passes §8.3 item 8 only when the request is an exact replay of a *finished* operation: the
    same principal (the enrolled owner), the same operation key, the same RequestHash and the same
    target. That is `Manager.OperationReplay`.
  - Everything else is refused at item 8 exactly as before. `ResourceExists` keeps its meaning
    ("exists and active"), and nil `Replay` keeps today's behaviour.
- **Retention.** A replay works for as long as the operation is retained: F4's caps and 30 days.

**F3. `Close` (S3).**
- `Close` marks the manager closed under the stream lock: no stream registers and nothing is
  written after that. It then closes every stream and waits on a WaitGroup until every
  attachment's release callback has run.
- The detach write is kept, because the attachment count is part of the inventory and needs an
  `inventory_seq` bump.
- Tests: `TestCloseWaitsForReleases` makes a release outlast the fork's `ShellHandler.Close` wait.
  T13 passed 200 of 200 runs under `-race`.

**F4. Operation-log caps (S4).**
- `MaxFinishedOps = 256` and `MaxRefusedOps = 32`, beside the 30 days. Running operations are never
  dropped; refused ones are dropped first.
- The reasoning:
  - The log exists for idempotency and restart, and the journal keeps the history.
  - A resend arrives within the 60 s permit lifetime plus the control plane's retries, so 256
    finished operations reach back far beyond any resend.
  - A refused operation (bad args, `busy`, `too_large`) is kept only so that the same key returns
    the same refusal, and 32 is more than a dashboard has in flight.
  - At about 600 bytes per operation, this keeps `state.json` under about 160 KB however long the
    engine runs.
- `State.Clone` is now a field-by-field copy, not a marshal and decode.
- `TestS4RefusedOperationsAreBounded`, 1,500 refused creates under `-race`:
  - per-write time 15.4 ms for the first 100, 16.6 ms for the last 100 (fsync included);
  - `state.json` 20 KB, holding 32 operations.

**F5. Journal bounds (S5).**
- **Size.** `journal.log` rotates to `.1` and `.2` at `JournalMaxBytes` (10 MiB), so there are at
  most 3 files and 30 MiB.
- **Age.** Rotated files older than 30 days are removed; the live file is pruned by line age.
- **Writes.** The file stays open; each entry marshals only itself (no state is re-marshalled per
  line) and is capped at 64 KiB.
- **Prune errors.** `Prune` checks the scanner's error and leaves the file untouched on failure.
- **App opens.** An admitted `app.open`, one per HTTP request, is journalled once per (permit,
  resource). Every refusal is journalled.

**F6. Header names are normalised (S6).**
- Every drop rule matches the name lowercased with `_` folded to `-`, as CGI, WSGI and Rack do for
  `HTTP_*`. `X_Forwarded_For`, `x_lem_token`, `Keep_Alive` and the like are therefore **stripped**,
  as their dashed forms are. The rest of the request is forwarded.
- Stripping rather than refusing keeps one behaviour for both spellings.

**F7. Approvals pin only what was observed (S7).**
- `listener_uid: U` with U not the engine's UID needs a listener of exactly U right now.
- `listener_uid: "none"` needs a connect that succeeds with no matching row.
- Either one, with nothing listening at all, is `invalid_argument`.
- The engine's own UID needs neither, as before.

**F8. Degraded `hello` (S8).**
- `state_id` is the newer file's own, peeked alongside the schema, when it is a well-formed id16.
- Otherwise it is a sentinel: base64url of the first 16 bytes of
  `SHA-256("lem-degraded-state-id-v1\0" ‖ machine_id)`.
- Either way, every `hello` reports the same `state_id`.

**F9. The façade is the only door (S9).**
- The providers are under `resources/internal/`. `Config` takes the tmux binary and socket, and
  `New` builds the providers itself. `resources.Units`, `TerminalStream` and `AppUpstream` re-export
  what callers need.
- **Streams.** `OpenTerminalStream` and `OpenAppStream` take `*protocol.ConnectionLease`. Only the
  verifier makes a live one: a nil or zero `ConnectionLease` now grants nothing and is already done
  (a minimal protocol change).
- **Operations.** `ApplyOperation` takes `protocol.VerifiedOperation`. Its fields are unexported,
  so only `VerifyOperationRequest` can make one, and it binds the grant, the exact bytes and the
  document.
- **Tests.** The tests in this package drive the unexported entry points with test grants, so that
  the owner and scope checks themselves are exercised. The verifier refuses a non-owner before the
  façade sees it (ADR-0002 note B10).

**F10. The ruling on `Origin`** (ADR-0003 §6.2, ADR-0004 §6.3).
- **Configuration.** `Config.Origins` carries the suffix, scheme and port. The app's own origin
  is ADR-0003 §3's label, computed from cp_origin (`Owner.Issuer`), the lease's principal, the
  machine ID and the lease's resource. Nothing in the stream open feeds it.
- **Where the code lives.** The label computation is in the façade (`Origins.AppOrigin`) because
  no shared implementation or vectors exist yet. It belongs in `internal/protocol`, with vectors,
  once the control plane computes labels too.
- **Gap: the engine has no source for the origin suffix.** Enrollment does not deliver it
  (`enrollment.confirm.response` has no member for it), so the integration task must configure it
  or the wire contract must add it.
- **Conflict found in ADR-0003, now amended.** ADR-0003 §6.2 had the worker send
  `Origin: http://<upstream literal authority>` on attributed non-GET requests, and the engine would
  now refuse that value. The amendment has the worker send its own origin, which the engine
  rewrites. The worker change belongs to the runtime task.
- **Refusals.** A refused `Origin` is `permission_denied`, which the integration maps to a 403.

**F11. Nits.**
- **N1.** The restart gate now blocks only terminal operations while tmux cannot be asked;
  app operations run.
- **N2.** The verifier's check order (existence before principal) is unchanged, because the
  vectors pin its reason codes. Only the control plane sees the reason.
- **N3.** `state.json` is the write-ahead record; the journal is written afterwards, and
  operations interrupted by a restart are journalled without args.
- **N4.** `tmux -V` is read once per process, and a failure is not cached.

**F12. Mutation runs for review 1.** Each control was removed on its own, and the named test
failed each time:

| # | Control removed | Test |
|---|---|---|
| N1, N2 | gone check in `register`, in `transport` | `TestS1DeleteRacesStreamOpen` |
| N3 | idempotency before step 5 | `TestS2ResendAfterSuccess` |
| N4 | the verifier's Replay hook | `TestS2ResendAfterSuccess` |
| N5 | step 5 requires active | `TestS2ResendAfterSuccess` |
| N6 | `Close` waits for releases | `TestCloseWaitsForReleases` |
| N7 | cap on refused operations | `TestS4RefusedOperationsAreBounded` |
| N8 | app.open journal dedupe | `TestS5AppOpenJournalledOncePerLease` |
| N9, N10 | prune scanner error, rotation | `TestJournalRotationAndPruneError` |
| N11 | `_`/`-` normalisation | `TestT21UnderscoreSpellings` |
| N12 | pin only observed UIDs | `TestS7ApprovalMustMatchObservation` |
| N13 | stored `state_id` | `TestS8DegradedHelloIsStable` |
| N14 | nil-safe `ConnectionLease` | `TestS9OnlyVerifierValues` |
| N15 (X7) | lease end closes app streams | `TestT32AppStreamsCloseOnRevocationAndLeaseEnd` |
| N16 | Origin refusal for unsafe methods | `TestOriginRule` |
| N17 | Origin rewrite | `TestOriginRuleWebSocket` |
| N18 | origin computed from the lease's resource | `TestOriginComputedFromLeaseResource` |
| N19 (X1) | grant machine check | `TestGrantForAnotherMachine` |
| N20 (X4) | restart gate | `TestReadyGate` |
| N21 (X5) | principal-scoped idempotency | `TestIdempotencyIsPerPrincipal` |
| N22 (X12) | `start_time` in absent rule | `TestClassifyStartTimeDistinguishesPIDReuse` |
| N23 (X13) | control characters in cwd | `TestCwdControlCharacters` |
| N24 (X15) | session name on load | `TestSessionNameCheckedOnLoad` |
| N25 (X18) | absolute path in `RoundTrip` | `TestRoundTripPathMustBeAbsolute` |
| N26 (X26) | `MaxResources` | `TestMaxResources` |
| N27 (X27) | `/proc/net` row slot | `TestProcNetRowStrictness` |

**F13. Imported-code flake.** `internal/agent/peerset` `TestDeadlineDoneBeatsExpiry`, untouched
since the verbatim import, failed in 2 of the 4 full gates run for this work and passed 30 of 30
alone. It arms a 1 ms timer and expects `Done()` to beat it, so it fails under load.
*Integration: `peerset` had no importer and was removed with its test (docs/fork/UPSTREAM.md).*

## G. Integration (`integration/alpha-slice`)

- **G1. Origins come from `hello_ack`** (ADR-0002 notes N1, a contract change): `SetOrigins`
  replaces F10's configuration gap. Until the first `hello_ack` the suffix is empty and every
  `Origin` is foreign, which fails closed. `Origins.Scheme` is gone (always https); `AppOrigin`
  is `protocol.OriginHost` plus the port, checked against the shared vectors (N2).
- **G2. C6 is done.** The framing lives in `internal/engine/host/streams.go`; nothing of
  the fork's `streamtype` HTTP, WebSocket, TCP or file handlers is left (they and `localdns`
  were deleted, so T23's mDNS resolver is gone too; the engine opens no TCP listener).
- **G3. C3 is settled by the ruling:** the app's own origin is rewritten to the upstream's, and
  gorilla's default `CheckOrigin` passes (`TestOriginRuleWebSocket`; end to end,
  `TestForeignOriginIsRefusedByTheEngine` in `e2e/probe`).
- **G4. E2 items now covered:** T22 (a SYN without `type` gets the uniform `not_found`,
  `host` `TestN18StreamAdmission`), T23 (above), T32 through the transport (`policy.revoke`
  → `PolicyRevoke` → `PolicyChanged` → `Lease.Done()` closes the streams; `host`
  `TestRevocationMidSessionSurvivesRestart`). T4's process-level ⊕ run is the harness's
  `TestTerminalSurvivesEngineRestart`, with lem-tmux and the engine in sibling containers as two
  units of one user session.
- **G5. The unit template** `lem-engine.service` has `RestartPreventExitStatus=3` (`TestUnits`).
- **G6. The harness's stand-in for `systemd --user`** is `e2e/userd`: it runs each unit from the
  embedded templates (`ExecStart`, `RuntimeDirectory`, `Restart`, `RestartSec`,
  `RestartPreventExitStatus`, with `%t`, `%E`, `@TMUX_BIN@`, `@LEM_BIN@` filled in), places
  `tmux.conf`, and binds `%t/systemd/private`, which is all `tmux.SystemdUserRunning` checks.

## H. Unique names (amended 2026-12-03)

- **H1. The rule.** A resource's label is its name. On one machine no two terminals share a name
  and no two apps do; a terminal and an app may. Two labels are the same name when, with leading
  and trailing white space (`unicode.IsSpace`) trimmed, they are equal under Unicode simple case
  folding (Go's `strings.EqualFold`): `Shell`, ` shell` and `SHELL` are `shell`. There is no other
  normalisation (no NFC, no full folding). Every row of the kind in `state.json` holds its name
  whatever its state: a stopped or failed terminal until it is pruned (30 days), an app until it
  is deleted. A running `app.create` holds its name too, although its row is written only when it
  finishes. Quarantined rows hold none.
- **H2. Where it is enforced: the engine.** `terminal.create` and `app.create` check the name in the
  write-ahead write itself (`ApplyOperation`; `internal/engine/resources/names.go`), under the
  operation lock that orders every create and the store's lock that orders every other write, so
  of two simultaneous creates of one name exactly one succeeds. The loser fails with the final
  (not retryable) wire code `name_taken`, recorded like the other refusals (D2), with a message
  the dashboard shows as it is: "This machine already has a terminal named shell." The name in it
  is the one the request gave. Idempotency comes first, so a resend of a create that succeeded gets
  that success, never `name_taken` against itself. No operation renamed a resource then (see R).
- **H3. Why the engine.** It owns the state; the control plane only caches each machine's inventory.
  A client's own check (the dashboard numbering "shell 2") is a courtesy: it races with every other
  device and tab, and an older client does not make it.
- **H4. Adoption** after state loss (§8) names the orphans `recovered`, `recovered 2`,
  `recovered 3`, …: the lowest free number against the names held at that moment, those adopted
  earlier in the same pass included, in the same write that adds them.
- **H5. Existing duplicates are left alone.** Rows that shared a name before the rule (made by an
  older engine, or older adoption) are not renamed or migrated; they load, are served and operate
  as before. The rule applies to new names only, and such a name stays held while either row lives.
- **H6. Compatibility.** An older engine does not enforce the rule. `name_taken` is a new value of
  the wire `op_error.code`, added to v1 as other pre-1.0 amendments were: a control plane (and its
  dashboard, which validates with the same bundled schema) older than this change refuses an
  `operation.result` carrying it and closes the engine's control channel (4002). Deploy the control
  plane before any engine with this change.
- **H7. A blank label is refused.** A create whose label is only white space fails
  `invalid_argument` ("label must not be blank"): a blank name is not a name. Only the creates
  check it (`resource.ValidateNewLabel`). A stored row is still checked with `ValidateLabel` alone,
  so a blank one made before loads and is not quarantined. The wire `label` format is left as it
  is, because the control plane applies it to every inventory snapshot: tightening it would make a
  new control plane refuse an old engine's snapshot holding a blank label (4002).

## R. Renames (amended 2026-12-03)

- **R1. The operations.** `terminal.rename` and `app.rename` target the resource
  (`{"kind":"terminal","id":…}` / `{"kind":"app","id":…}`) with args `{"label": …}`; the permit's
  `act` is the operation's kind and its `res` the resource (`internal/protocol/permit.go`, the
  `scope` switch), so a rename needs a grant for exactly that action on exactly that resource, and
  a permit for any other action (a stop, an attach) or another resource admits no rename. The
  control plane issues them like the other operations (`internal/cp/live/api.go` `opActions`,
  `internal/cp/signing/issue.go`), to the owner only.
- **R2. What changes.** Only the row's `label` and `updated_at`. Its ID, and so its browser origin
  (ADR-0003: derived from user, machine and resource IDs, never the label), its session, its
  route, its connections and attachments stay as they are; nothing reconnects. The finished
  operation is recorded and journalled like the others, and the inventory reports the new label
  (seq bumped) in the next snapshot.
- **R3. The rule.** The same as H1, against the other rows of the kind on the machine (a running
  `app.create` included): the resource's own name, recased or respaced, is not taken. A taken
  name is the final `name_taken`, with H2's message. A blank or invalid label is
  `invalid_argument`, as for a create (`ValidateNewLabel`).
- **R4. Atomic with the creates.** The check and the write are one store update
  (`Manager.rename`, `internal/engine/resources/ops.go`), under the operation lock that orders
  every create and the store's lock, so a rename and a create (or two renames) of one name never
  both succeed (`TestConcurrentRenameAndCreate`). Idempotent on the key like every operation (D2).
- **R5. Which states.** Every row of the kind, whatever its state: a stopped, exited or recovered
  terminal can be renamed. Admission checks the row exists (`admitNamed`), and the permit
  verifier's item 8 asks `VerifierConfig.Named` for the two rename actions instead of
  `Resources` (active rows only), so a stopped terminal's rename is not refused as missing. A
  quarantined row is not a row: `not_found`.
- **R6. Compatibility.** An engine without this change does not know the two actions and refuses
  them `not_found` (reason `scope`, never relayed to the browser). The dashboard offers Rename only
  to engines it cannot tell are older than v0.1.4 (`lib/engine-features.ts`), and words a
  `not_found` from one whose version cannot tell as "needs Lem Engine v0.1.4 or newer". The new
  wire kinds are added to v1 as other pre-1.0 amendments were: deploy the control plane before
  the dashboard uses them (the CP's schema must know them to relay them). A dashboard tab loaded
  before the control plane's deploy does not know `alias_taken` or `current_alias` either (ADR-0002
  implementation notes, O5): it works again once reloaded.
- **R7. No control-plane audit.** A resource rename leaves no control-plane audit row; the
  engine's journal records it, as it does every operation. That is acceptable: the control plane
  audits no other resource operation either (a create or a stop), a label grants nothing and is
  not shown to anyone but the owner, and a rename permit the engine refuses is audited like any
  other (`permit.rejected_by_host`).

## S. Touch scroll: what a drag costs, and local scrollback (2026-12-03)

- **S1. What tag 5 is today.** A drag at a shell prompt goes to the engine (§4.1.3), one tmux call
  per message, and comes back as tmux's redraw: a round trip per step, over the relay when the
  connection is relayed. The tmux call itself is 3 to 5 ms (`TestTerminalScrollRedraws` logs it);
  the rest is the path. The frame keeps one scroll in flight and sums the steps made meanwhile, so
  a drag costs one round trip per redraw, whatever the path's latency, and never queues work at
  the engine (before, a step was sent every 50 ms whatever came back). Engines after v0.1.4
  say they take tag 5 in the terminal's SYN reply (`{"scroll":true}`); for one that does not, the
  dashboard's reading of its version decides (§4.1.3: v0.1.4 takes it silently, v0.1.3 and older
  drop it and get a note instead of a drag into nothing). A second cause of the "slow and glitchy" drag was
  in the page: a touch's events go to the node it started on, xterm replaces a row's text nodes on
  every redraw, and from a node out of the document the events reach no ancestor. A drag that
  started on text stopped at the first redraw (the e2e saw a second drag move 3 rows of 20, the
  rest showing only at the next drag), and a long press on text never ended. The frame now listens
  on that node as well. Measured in the runtime suite (fake host, redraw 20 ms after each
  scroll), a 20-row drag over 20 steps of 16 ms: before, 10 to 12 messages of 1 to 3 lines, the
  first 68 to 133 ms after the drag began (the 50 ms tick); now 19 or 20 messages of a line each,
  the first 22 to 89 ms after, since a redraw this fast answers each step before the next. Over a
  slower path the steps made while one is in flight go together, one message per round trip.
- **S2. Why it cannot feel like Termius.** Termius scrolls a buffer on the phone: each frame of a
  drag moves pixels already there. Here each step waits for the engine, and tmux redraws whole
  rows, so a drag moves in row steps, a round trip behind the finger. Tuning the sending changes
  how far behind, not that it is behind.
- **S3. Local scrollback, the options.**
  - *Outer screen without the alternate screen* (`terminal-overrides ',xterm*:smcup@:rmcup@'`):
    tmux's own scrolling would push lines into xterm's scrollback. But tmux redraws without
    scrolling (attach, resize, clear, a pane split), so the scrollback fills with repeats and
    partial screens; a full-screen program's scrolling (vim, less, htop) lands in it as history;
    a reload starts with none. One line of `tmux.conf`, and wrong in every case that matters.
  - *Control mode* (`tmux -CC`): the page would parse `%output` per pane and draw the panes
    itself, as iTerm2 does: real local scrollback, but a new terminal model in the page (layout,
    panes, flow control and pause mode, resize negotiation). Far more than scrollback needs.
  - *History on demand* (recommended): a scroll at a shell prompt opens a read-only history view
    over the live terminal (a second xterm in the frame, scrollback only) and asks the engine for
    the pane's history a page at a time: a new terminal DAT tag, request `[6][from i32][lines
    u16]`, answer `[6][...]` chunks of `capture-pane -p -e -J -S <from> -E <to>` for the session's
    active pane, at most 64 KiB an answer and `history-limit` (10000) lines in all. The view
    scrolls natively and at once, with the platform's momentum; the next page is asked for as the
    view nears its top, so only the first page of a gesture waits (and can be asked for on the
    touch's start). Typing, or scrolling past the bottom, closes it. A pane in its alternate
    screen (vim, less) has no history: scrolls go to it as Up and Down, as now (S1).
    Correctness: `-J` joins wrapped lines, so the view reflows to the frame's width; `-e` keeps
    colours; the history is read when asked, so a reload, a reconnect or a second viewer has it
    too, and no one's view depends on another's. Memory: what was fetched, at most the history
    limit (about 1 to 2 MB with escapes). Security: the bytes are the pane's own history, which
    the viewer can already reach through tmux's copy mode; the tag needs the same
    `terminal.attach` permit as the stream, a bound on the request and the answer, and the hostile-
    output rules of the live view (no OSC 52, links http(s) only, no title). Cost: the engine
    (one tmux call per page, a bounded reader), the frame (the view, paging, the handoff back to
    the live screen), ADR-0004 §4.1.3, and tests at each level (tmux, fake host, e2e): a PR of its
    own. Selection and copy then work in the history view exactly as in the live one.
- **S4. Until then.** Tag 5 with one scroll in flight (S1), the hint on older engines, and copy of
  what was scrolled to: tmux's copy mode holds the view still, so a selection made there stays on
  its text until the next drag (which clears a touch selection) or keystroke.
- **S5. Built: history on demand (2026-12-04, ADR-0004 §4.1.3 "History").** As S3 recommends,
  with these changes:
  - *One capture a view, not one a page.* The open reads the whole pane once (`capture-pane -S -`:
    a full 10000-line history, 52 KB, read in 15 ms on tmux 3.3a, as `TestHistory` logs it), and
    the engine keeps it for that stream; pages are cut from it. Pages of one view are then consistent with each other
    while new output arrives (a capture per page would shift under the reader as tmux trims its
    history 10% at a time), and paging costs no tmux call. Each page carries the SGR state at its
    first line, so it renders on its own.
  - *An HTML view, not a second xterm.* Lines as `div`s of styled `span`s, over the grid in its box
    and type: native scrolling and momentum, native selection (mouse, keyboard, a long press, across
    pages), and no second terminal emulator parsing captured bytes. Only SGR is honoured, which is
    stricter than xterm (no OSC 8 links, titles or OSC 52 at all). Wide characters take two cells.
  - *The line under the finger stays under it.* The view starts bottom-aligned (its last rows are
    the screen's), and the travel made while the first page comes is applied when it lands. The
    next page (500 lines) is asked while three screens remain above, so a scroll step never waits
    for the network.
  - *Wheel.* A wheel up at a shell prompt on the desktop opens it too (xterm would send Up there,
    the shell's history). A program that tracks the mouse keeps the wheel; a full-screen program
    (the open's answer says alt) gets tag 5 for a second, then the view is asked for again.
  - *Back to live.* Typing (the key goes to the shell; a paste key pastes, cleaned), Live, a pull of
    72 px or a wheel of three rows past the bottom. Output meanwhile goes to the live screen below
    and marks Live with a dot; then the next input (a key, a paste, an IME's commit, a phone
    keyboard's text) only goes live and is not sent, since it could answer a prompt the owner never
    saw ("Overwrite? [y/N]"). At the view's bottom the view is
    pixel for pixel the screen it was, so new output there closes it instead.
  - *Never stuck opening.* An open the engine cannot queue is answered unavailable, and an open
    unanswered after 3 s scrolls the old way (tag 5). The engine answers every open once, an
    unavailable for a dropped one possibly ahead of answers queued before it, so the frame counts
    answers and takes the last to arrive (the engine's snapshot), never resetting the count.
  - *Release impact.* The frame and dashboard ship with the deploy; tag 6 needs the next engine. On
    a v0.1.4 engine (no `history` in its SYN reply) a drag is tag 5, tmux's copy mode, as before;
    after upgrading, the history view. v0.1.3 keeps its note.
