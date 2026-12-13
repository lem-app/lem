# ADR-0004: Lem Engine resources, execution providers and local API

- **Status:** Proposed (revision 2, after review 1)
- **Date:** 2026-11-27
- **Deciders:** project owner
- **Depends on:** ADR-0001 (transport), ADR-0002 (identity, enrollment, permits), ADR-0003 (origins)
- **Settled, not revisited here** ([`PLAN.md`](../reorientation/PLAN.md) at `e14a243`):
  - a Go engine forked from a vertical slice of BitBang, and a new Go control plane;
  - **Harbor is removed** (decision 5);
  - **sharing is post-alpha** and will be enabled from the dashboard; until then everything is owner-only (decision 8);
  - tmux prefix and copy-mode stay enabled, linger needs explicit consent, the same local user is the owner on the socket, and retention is 30 days (decision 9);
  - YAGNI: no plugin system and no scheduler.

Evidence markers:

- **[V `path:line`]** — verified by reading the source at the pinned SHA.
- **[V tmux 3.4]** — checked on this machine's tmux 3.4, using a private `-S` socket and an empty `HOME`, during the ADR's preparation.
- **[A]** — assumed; check it in the P1 spike, especially at the tmux 3.2 floor.

Pins: bitbang-cli `4d1610a`, p2claw-agent `4b62d41`. Lem paths are under `server/app/` at `b8801ac`.

Scope tags:

- **ALPHA** — built for the alpha slice: enrol two machines, open a persistent terminal on each, publish and view one local port. Everything in the alpha is owner-only.
- **P5** — specified here because PLAN schedules it at P5 (local API and CLI).
- **LATER** — sketched only, to show it fits without changing ALPHA interfaces.

---

## 1. Context

The requirements are brief R5, R6, R11, R13–R15, §5.3–5.4, §7 and the §8 threat table.

### Lem host (Python)

The Python host has no terminals, no execution, no local socket and no resource CLI [V per `lem-host.md` §3]. These invariants are carried over as principles:

- The strict port resolver returns `None` rather than guess [V `services/status.py:334-379`, `:405-439`]. Its regex accepts `0.0.0.0:` and never checks the bind address, so refusing non-loopback bindings is new logic.
- The router never falls through to the local API [V `tunnel/router.py:157`].
- One active job per service, enforced by a partial unique index [V `jobs/db.py:42-67`]. Orphaned jobs are failed on restart [V `jobs/db.py:69-95`].
- Errors are RFC 7807 problems [V `security.py:522`].

The anti-pattern to remove: an authorised tunnel peer gets the root token stamped onto its requests [V `tunnel/http_proxy.py:610-617`].

### BitBang fork (Go)

What the fork already provides:

- A per-session `StreamHandler` interface [V `internal/streamtype/streamtype.go:35-56`].
- Handler sets built per peer [V `cmd/bitbang/serve_scope.go:38-80`]. The same function also builds an in-process `HTTPLocal` dispatcher [V `:66-77`], which Lem does not build.
- No SYN before the handshake [V `internal/session/session.go:140-153`]. A SYN without `type` defaults to `http` [V `:176-178`]. Unknown types are rejected [V `:181-185`].
- `ShellHandler`:
  - `ForcedArgv`, `ForcedEnv`, `ViewOnly`, `AcquireSlot`, `MaxConcurrent` and the console mirrors [V `internal/streamtype/shell.go:341-412`];
  - refuses client argv when pinned, and then ignores client env and cwd [V `shell.go:599-641`];
  - the SYN payload `shellOpen` has `pty` defaulting to `false` [V `shell.go:538-547`];
  - **FIN does not end the process**: `OnFIN` only closes stdin, which is a no-op for a PTY [V `shell.go:910-946`]. SIGHUP is sent only from `OnReset` [V `:918-930`] and `Close` [V `:488-535`].
- tmux share:
  - forced `attach-session` / `attach-session -r` [V `internal/share/worker.go:136-137`, `:426-439`];
  - a tmux ≥ 3.2 floor [V `internal/share/tmux.go:177`];
  - `AttachEnv`, which only drops `TMUX`/`TMUX_PANE` and fixes `TERM` [V `tmux.go:222-245`].

The fork's proxy re-points its target in three places:

1. the connect-time probe redirect [V `internal/streamtype/http.go:144-160`];
2. the **per-request redirect, which also follows the redirect server-side** (`return nil`) [V `http.go:520-540`];
3. dynamic mode [V `http.go:701-745`].

`allowRebind` [V `http.go:270-282`] gates the first two. Fixed-target resolution [V `http.go:96-103`, `:698-700`] is sound on its own. Insecure TLS for "local" targets is in `http.go:299-303` and in `wsDialerInsecure` [V `websocket.go:38-43`]. `localdns` opens UDP mDNS listeners [V `internal/localdns/localdns.go:174-180`].

Today the access code is checked in the `Authorize func(code string) (protocol.Access, bool)` hook [V `internal/peer/connection.go:93-103`]. A permit verifier needs a **new hook signature**; it is not a drop-in replacement.

### p2claw (patterns only)

- A `peer_cred` socket check that closes the connection without writing anything [V `crates/agent/src/local_api.rs:298-349`].
- A directory ownership check [V `local_api.rs:364-391`].
- Write-then-wait for ack, or report pending [V `local_api.rs:700-760`].
- Atomic 0600 writes [V `routes.rs:546`, `:584-587`]. Three gaps that Lem fixes: the mode applies only when the temp file is created, the parent directory is never fsynced, and the in-memory table is swapped before the write [V `routes.rs:364-373`].
- **Its downgrade guard does not keep the file.** A newer schema is classed `Corrupt`, the file is renamed aside, and the table starts empty [V `routes.rs:299-318`, `:470-475`]. Lem's rule (§8) is stricter and is new, not a port.
- The coordinator overwrites an app's auth [V `coord_conn.rs:778`]. Lem inverts this.

## 2. Decision (summary)

1. **The engine is the source of truth** for what exists on its machine. The control plane holds a cache fed by inventory snapshots. ALPHA kinds are `terminal`, `app` and `operation`.
2. **Persistent terminals use tmux.**
   - A dedicated `lem-tmux.service` (`systemd --user`) runs the tmux server on a Lem-only socket with a Lem-only config.
   - The engine never starts a tmux server itself (`-N` on every command).
   - Attachments run the fork's `ShellHandler` behind a specified adapter (§4.1.3).
3. **Apps are fixed, host-owned routes.** In the ALPHA the upstream is a literal `127.0.0.1` or `::1` and a port.
   - All three re-targeting paths of the fork's proxy are removed.
   - A dial-time guard independently enforces loopback, the exact address and port, and a listener owned by the engine's UID.
   - The engine has no TCP listener and builds no in-process HTTP handler.
4. **One ALPHA way to publish an app: the dashboard**, through `operation.request{kind: app.create}`.
   - The dashboard already needs that path to create terminals, so publishing adds one operation kind and one form.
   - The local socket and CLI would add a second authenticated surface for the same outcome. They stay at P5 as PLAN schedules (§10).
5. **Providers are small interfaces, one per kind**, with explicit capabilities. A capability the provider lacks returns `unsupported`; it is never emulated.
6. **Mutations are operations.**
   - Each has an idempotency key, write-ahead persistence and reconcile-on-restart.
   - At most one active operation per resource.
   - No cancellation in the ALPHA: every ALPHA operation is a single sub-second step.
7. **Owner-only authorisation in the engine.**
   - Every stream open and every operation needs an ADR-0002 `Grant` whose principal is the enrolled owner.
   - Inventory flows one way: nothing in an ack changes local state.
   - The policy epoch and revocations are persisted.

## 3. Resource model

### 3.1 Identifiers and envelope (ALPHA)

- **IDs** are opaque, `<prefix>_<ULID>`, generated by the engine. Prefixes are `trm`, `app` and `op`; LATER adds `wsp`, `wkl` and `vol`. The machine ID comes from ADR-0002.
- **Labels** are at most 64 bytes of UTF-8, with no control characters and no `#`. They are display-only and are never passed to tmux or to a shell.
- **Names are unique per kind** *(amended 2026-12-03)*. A label is the resource's name: on one machine no two terminals share one and no two apps do, compared case-insensitively after trimming. The engine enforces it; a create of a taken name fails `name_taken`, and a create of a blank one (only white space) `invalid_argument`. See the implementation notes, section H.

```go
package resource

type Kind string

const (
    KindTerminal  Kind = "terminal"
    KindApp       Kind = "app"
    KindOperation Kind = "operation"
    KindWorkspace Kind = "workspace" // LATER
    KindWorkload  Kind = "workload"  // LATER
    KindVolume    Kind = "volume"    // LATER
)

type Ref struct {
    Kind Kind   `json:"kind"`
    ID   string `json:"id"`
}

type Meta struct {
    Ref         Ref       `json:"ref"`
    Label       string    `json:"label"`
    WorkspaceID string    `json:"workspace_id,omitempty"` // LATER; empty = machine-level
    CreatedAt   time.Time `json:"created_at"`
    UpdatedAt   time.Time `json:"updated_at"`
    Recovered   bool      `json:"recovered,omitempty"` // adopted after state loss (§8)
}
```

There is no audience field in the ALPHA: every resource is owner-only by construction. Sharing adds an audience field later, additively (§6.4).

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §5.1, §13):* not an audience field. Grants (shares, and the publications of [ADR-0011](0011-publishing-apps.md)) live in one separate engine list keyed by resource ID, so there is one place to revoke, expire, reconcile and report; a resource's grants are deleted in the same write as the resource.
*Withdrawn in part 2026-12-08 with ADR-0011:* the list holds shares only; there are no publications.

### 3.2 Terminal session (ALPHA)

```go
type TerminalSpec struct {
    // Cwd: absolute; resolved with filepath.EvalSymlinks. The resolved path must be a
    // directory owned by the engine UID, and must contain neither '#' nor ';':
    //   - tmux format-expands -c, and "#(…)" executes [V tmux 3.4];
    //   - an argument ending in ';' is a tmux command separator [V tmux 3.4].
    // tmux receives the resolved string, never the input. The default, $HOME from
    // getpwuid(3), passes the same checks. Cwd is kept locally and never sent to the
    // control plane.
    Cwd  string `json:"cwd,omitempty"`
    Cols uint16 `json:"cols"` // 2..1000
    Rows uint16 `json:"rows"` // 2..1000
    // No argv and no env. The shell is the login shell from getpwuid(3), not $SHELL,
    // run as [shell, "-l"]. Arbitrary commands are workloads (LATER).
}

type TerminalState string

const (
    TermStarting TerminalState = "starting"
    TermRunning  TerminalState = "running"
    TermStopping TerminalState = "stopping"
    TermStopped  TerminalState = "stopped" // stopped explicitly
    TermExited   TerminalState = "exited"  // no live pane remains
    TermLost     TerminalState = "lost"    // positive evidence that the server or host went away (§4.1.2)
    TermFailed   TerminalState = "failed"  // creation failed
)

type TerminalStatus struct {
    State          TerminalState `json:"state"`
    ExitCode       *int          `json:"exit_code,omitempty"` // the initial pane's code, if it was recorded
    Attached       int           `json:"attached"`            // live attachments counted by the engine
    LastAttachedAt *time.Time    `json:"last_attached_at,omitempty"`
    Unavailable    bool          `json:"unavailable,omitempty"` // tmux unreachable right now; State is last known
    // Local only: tmux session name, initial pane id, server pid, boot_id.
}
```

### 3.3 App route (ALPHA)

```go
type UpstreamKind string

const (
    UpstreamLoopback  UpstreamKind = "loopback"  // ALPHA
    UpstreamContainer UpstreamKind = "container" // LATER
)

type Upstream struct {
    Kind UpstreamKind   `json:"kind"`
    Addr netip.AddrPort `json:"addr"` // loopback: exactly 127.0.0.1 or ::1, port 1..65535
    // container (LATER): WorkloadID, ContainerPort
}

type AppSpec struct {
    Upstream Upstream `json:"upstream"`
    // Scheme is always "http" in the ALPHA, with WebSocket always allowed: dev servers need it for HMR.
}

type AppReachability string

const (
    AppReachable       AppReachability = "reachable"        // a TCP connect succeeded and the listener UID matches
    AppUnreachable     AppReachability = "unreachable"      // nothing is listening
    AppForeignListener AppReachability = "foreign_listener" // the listener's UID differs from the one pinned (§4.2)
)
```

The app row also stores `ListenerUID *uint32`, the UID pinned at creation (§4.2 check 3).

`app.create` takes `{label, port, addr?, listener_uid?}`:

- If `addr` is omitted, the engine probes `127.0.0.1:port`, then `[::1]:port`. It pins the first one whose listener is owned by the engine's UID, then the first that answers, or `127.0.0.1` if neither answers.
- `listener_uid` is how the owner approves another UID (§4.2).
- After creation the upstream never changes, and no other address is tried at stream time.
- A port with nothing listening is accepted: a dev server often starts later.
- The only probe is a single TCP connect to the pinned address, with a 1 s timeout, every 30 s.

### 3.4 Operation (ALPHA)

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §6.2):* a fifth kind, `share.grant`, owner-only, is the only operation that adds or widens access, for shares and publications alike; access is removed by `policy.revoke{grants}`, never by an operation.
*Withdrawn in part 2026-12-08 with ADR-0011:* `share.grant` is for shares only; there are no publications.

```go
type OpKind string

const (
    OpTerminalCreate OpKind = "terminal.create"
    OpTerminalStop   OpKind = "terminal.stop"
    OpAppCreate      OpKind = "app.create"
    OpAppDelete      OpKind = "app.delete"
)

type OpState string

const (
    OpQueued    OpState = "queued"
    OpRunning   OpState = "running"
    OpSucceeded OpState = "succeeded"
    OpFailed    OpState = "failed"
)

type Operation struct {
    ID          string     `json:"id"`        // "op_…", generated by the engine
    Key         string     `json:"key"`       // idempotency key from the requester
    Principal   string     `json:"principal"` // "<iss>|<sub>" or "local:uid=N" (P5)
    Kind        OpKind     `json:"kind"`
    Target      Ref        `json:"target"`   // the resource; for *.create, the new resource's Ref
    RequestHash [32]byte   `json:"-"`        // SHA-256(D("lem-op-request-v1") ‖ request bytes as received), computed by the engine (§9)
    State       OpState    `json:"state"`
    Error       *Error     `json:"error,omitempty"`
    CreatedAt   time.Time  `json:"created_at"`
    FinishedAt  *time.Time `json:"finished_at,omitempty"`
}
```

Rules:

- **Idempotency.**
  - `(Principal, Key)` is unique.
  - Same key and same hash: the existing operation comes back, whatever state it is in, `failed` included.
  - Same key, different hash: `idempotency_mismatch`.
  - To retry a failed operation, the client sends a **new** key. Transport-level resends reuse the key
    and the request bytes, under a **fresh** operation permit: the earlier permit's `jti` is spent
    and is refused as a replay (ADR-0002 §8.3). The same key and the same hash then return the
    existing operation.
  - `Error.Retryable` means "a new request may succeed".
  - Finished operations are kept for 30 days (decision 9), and at most 256 of them, of which at
    most 32 refused ones (failed before they ran: invalid args, `busy`, `too_large`, `name_taken`). Refused ones
    are dropped first; running ones never. A resend whose operation was dropped runs again under
    its key. The journal keeps the history.
- **Serialisation.**
  - One worker per resource. Operations on different resources run concurrently.
  - A second mutating operation on a resource with one queued or running fails immediately with `busy`, carrying the active operation's ID.
- **Write-ahead.** Before it touches tmux or the network, `terminal.create` persists in a single atomic write:
  - the operation as `running`;
  - the new resource row as `starting`, with its ID and therefore its tmux name `lem-<id>`.

  Only then does it run `new-session`, and it persists `running` afterwards. `app.create` and the deletes persist their rows before they report success.
- **Restart.** No new work is accepted until every `queued` or `running` operation has been reconciled:
  - `running` operations are checked with `Observe`. If the resource is in the target state, the operation becomes `succeeded`; otherwise it becomes `failed`/`interrupted`, and a `starting` row becomes `failed`.
  - `queued` operations become `failed`/`interrupted`. They are not re-run, because the requester may have given up.
- **LATER, additive.**
  - A `cancelling` state, `operation.cancel`, and `Cancellable` for long-running operations.
  - `generation`/`observed_generation`, and `If-Match` once desired and observed state can diverge (workloads).
  - `Phase`/`Progress`.

### 3.5 LATER kinds (sketch)

| Kind | Spec | States |
|---|---|---|
| `workspace` | runtime `native`/`container`, source directory or git URL, volume refs | `creating → ready → running → stopped → deleting → deleted`, plus `error` |
| `workload` | argv **array**, or image digest / Compose project; names of host-local secrets, never their values; limits | `pending → running → exited(code)`, `failed` or `stopped` |
| `volume` | path or engine volume, retention | `present → deleting → deleted`. Deleting is its own operation with its own action. |

Compose/OCI app installs (PLAN P6) are workloads plus an app route whose upstream is `container`. There is no catalog adapter.

## 4. Providers

Each provider is a concrete type that `main` wires to its kind. There is no registry, no loading and no universal provider interface.

```go
package provider

type Capability string

const (
    CapTermPersistent           Capability = "terminal.persistent"
    CapTermSurvivesEngineRestart Capability = "terminal.survives_engine_restart"
    CapTermViewOnly             Capability = "terminal.view_only" // false in ALPHA (§6.4)
    CapAppLoopback              Capability = "app.upstream.loopback"
    CapAppContainer             Capability = "app.upstream.container" // LATER
)

type Capabilities struct {
    Provider  string              `json:"provider"`
    Available bool                `json:"available"`
    Reason    string              `json:"reason,omitempty"` // e.g. "tmux >= 3.2 not found", "systemd --user not running"
    Version   string              `json:"version,omitempty"`
    Has       map[Capability]bool `json:"has"` // a missing key means false
}
```

### 4.1 TerminalProvider (ALPHA, implementation `tmux`)

```go
type AttachMode string

const (
    AttachControl AttachMode = "control"
    AttachView    AttachMode = "view" // LATER: refused with unsupported in ALPHA
)

type AttachCommand struct {
    Argv []string
    Env  []string
}

type TerminalProvider interface {
    Capabilities(ctx context.Context) Capabilities
    // Create is idempotent on id: if lem-<id> already exists on the current server, it returns its status.
    Create(ctx context.Context, id string, spec TerminalSpec) (TerminalStatus, error)
    // Observe uses one tmux call. Unreachable tmux gives err=unavailable and no state changes.
    // recorded is what the engine recorded for each terminal, keyed by ID (session name, initial
    // pane, server PID and start time, boot ID): the §4.1.2 positive-evidence rules compare
    // against it. orphans lists lem-trm_* sessions with no entry.
    Observe(ctx context.Context, recorded map[string]TerminalLocal) (map[string]TerminalStatus, []string /*orphans*/, error)
    // Stop is idempotent: an absent session returns nil.
    Stop(ctx context.Context, id string) error
    Attach(ctx context.Context, id string, mode AttachMode) (AttachCommand, error)
    // Adopt records a surviving session's local facts (its first pane as the initial pane, the
    // current server, the boot ID): for adoption after state loss (§8) and for a terminal.create
    // interrupted after new-session (§3.4 restart rule).
    Adopt(ctx context.Context, id string) (TerminalStatus, error)
}
```

`Create` and `Adopt` return the local facts in `TerminalStatus.Local` (never sent) for the engine to
persist.

A later container provider returns `podman exec -it … tmux attach …` from `Attach`, and the interface does not change.

#### 4.1.1 Server, socket and config

**Units.**

- `lem-tmux.service` runs `tmux -D -S %t/lem-tmux/tmux.sock -f <lem>/tmux.conf`, with `RuntimeDirectory=lem-tmux` (mode 0700) and `Restart=on-failure`. `-D` runs the server in the foreground and takes no command [V tmux 3.4: `-D new-session` is a usage error].
- The engine unit has `Wants=`/`After=lem-tmux.service` but **no** `PartOf=`/`BindsTo=`, so restarting or upgrading the engine leaves the shells running.
- The engine's own socket directory is a separate `RuntimeDirectory=lem` (0700). Because the two units own separate directories, stopping one never deletes the other's socket.

**The engine never starts a tmux server.**

- Every tmux command the engine issues carries `-N` [V tmux 3.4: with no server it exits 1 and starts nothing; presence at 3.2 is A].
- Without `-N`, an absent server would be auto-started by the engine's own command [V tmux 3.4]. That server would read `~/.tmux.conf` [V tmux 3.4] and live in the engine's cgroup.
- If the server is unreachable, the provider returns `unavailable`. The engine never falls back to a server of its own.

**Requirements.**

- `systemd --user` is required. Without it, `Capabilities.Available=false` with a reason; there is no setsid fallback.
- The end-to-end harness's engine containers run a user manager.

**`tmux.conf`, which Lem owns.**

- Set: `exit-empty off`, `status off`, `history-limit 10000`, `update-environment ""`, `set-clipboard off`, `default-terminal tmux-256color`.
  `exit-empty off` keeps the server up when the last session ends: an exit with status 0 is not
  restarted by `Restart=on-failure`. `-D` already behaves this way on tmux 3.3a; the line states
  the intent (review 1).
- The prefix and copy-mode stay at tmux defaults (decision 9).
- `remain-on-exit` is **not** set globally (§4.1.2).

**Environment.**

- The shells' environment comes from the tmux server, which inherits the user manager's environment. Using `-l` makes the login shell read the user's profile, so `PATH` additions apply.
- The attach client's environment is an explicit `ForcedEnv`: `TERM=xterm-256color`, plus `HOME`, `PATH`, `LANG` and `LC_*` from the user manager.
- The attach argv carries `-u` (UTF-8) [A].

#### 4.1.2 Commands and state rules

**Names and targets.**

- Sessions are named `lem-<id>`, where `<id>` is generated by the engine and contains no `#`. tmux also format-expands session names [V tmux 3.4: `#(…)` in `-s` executed].
- Every target uses exact match: `-t =lem-<id>` for sessions, `-t =lem-<id>:` for windows and panes. Without `=`, `kill-session -t lem-trm_ab` exited 0 and **killed `lem-trm_abc`** when `lem-trm_ab` did not exist [V tmux 3.4].

**Create.**

```text
new-session -d -P -F '#{pane_id} #{pid}' -s lem-<id> -x C -y R -c <cwd> -- <shell> -l
```

- argv has at least two elements, so tmux execs it directly; a single-element argv runs through `sh -c` [V tmux 3.4].
- The engine records the initial pane ID and the server PID, then runs `set-option -p -t <pane> remain-on-exit on` on that pane only [V tmux 3.4].

**Observe.** One client invocation of two commands, with `-u` like every client:

```text
display-message -p 'lem|S|#{pid}|#{start_time}' ;
list-panes -a -F 'lem|P|#{pane_id}|#{pane_dead}|#{pane_dead_status}|#{pane_dead_signal}|#{session_name}'
```

- **Format.** Fields are separated by `|`, which tmux prints unchanged in any locale. Every line
  starts with a fixed tag, and the session name, the only free text, comes last. A tab is not
  used: without a UTF-8 locale tmux prints it as `_` [V tmux 3.3a], which is how the fork's share
  code came to misread live shares. tmux escapes control characters in `-F` output, so a session
  name cannot inject a line (review 1).
- **Server line.** On a server with no sessions, `list-panes -a` fails with `no current target`
  and prints nothing. The server line is printed regardless, so the server PID and `start_time`
  that the rules below need are always known.

- **Session with at least one live pane:** `running`.
  - Users may open windows and splits (the prefix is enabled), and the engine **never kills a session that still has a live pane**.
  - If the initial pane is dead while other panes live, the engine kills that one dead pane [V tmux 3.4: the session survives].
- **Session with no live pane:** `exited`, with the initial pane's code. The engine then kills the session, which holds no live work.
  - `#{pane_dead_status}` is empty when a shell dies by signal; the engine then reads `#{pane_dead_signal}`, and `ExitCode` stays nil [A].
  - **Dead before reaped.** tmux can mark a pane dead (its PTY closed) before it has reaped the
    process: `pane_dead` is 1 while `pane_dead_status` and `pane_dead_signal` are both empty,
    sometimes for seconds [V tmux 3.3a]. A dead initial pane in that state is left alone for one
    pass, so its exit code is not lost by killing the session too early. If it is still dead on the
    next pass it is handled as dead, with `ExitCode` nil. No live work is touched; the cost is up to
    one reconciler interval of delay.
- **Session absent from a reachable server with the same PID:** `exited`, with the code unknown.
  - The user closed the last window or ran `kill-session`; or the dead initial pane was removed and then the last split exited, at which point tmux destroys the session itself [V tmux 3.4: `has-session` fails, server PID unchanged].
- **`lost` only on positive evidence:**
  - `/proc/sys/kernel/random/boot_id` differs from the one recorded at creation; or
  - tmux is reachable, its server PID (and `#{start_time}`) differ from those recorded, and `lem-<id>` is absent.
- **tmux unreachable** (socket ENOENT or ECONNREFUSED, timeout, EAGAIN): `unavailable`, and no state changes. A transient error therefore never ends a session.

**Stop.** `kill-session -t =lem-<id>`. Stopping also closes the terminal's attachments (§4.1.3).

**Orphans.** `lem-trm_*` sessions with no row are never killed. They are adopted after state loss (§8).

#### 4.1.3 Terminal stream adapter over the fork's `ShellHandler`

Lem's `terminal` handler claims `type:"terminal"`. For each admitted SYN it:

1. Constructs one `ShellHandler` per attachment with:
   - `ForcedArgv = ["tmux","-N","-u","-S",sock,"attach-session","-t","=lem-<id>"]`;
   - `ForcedEnv` as in §4.1.1;
   - `StdoutMirror = StderrMirror = nil`, so terminal bytes never reach journald;
   - `MaxConcurrent = 0`;
   - `AcquireSlot` capping attachments at 8 per terminal.
2. Passes the inner handler a synthesised payload `{"type":"shell","pty":true,"cols":C,"rows":R}`. No client byte is copied into it.
3. Routes DAT, FIN and reset for that stream ID to that instance.
4. **Maps FIN to `OnReset`**, which sends SIGHUP to the attach client, and then calls `Close`. In the fork, FIN alone leaves the client running.
5. Also calls `Close` on reset, on lease end or revocation, and on terminal stop.

**Scroll (tag 5, Lem's own; 2026-12-03).** The browser's DAT tags are the fork's (0 stdin, 4 resize)
plus `[5][lines i16 LE]`: a touch screen's one-finger drag at a shell prompt (term.js). The attach
client sits in tmux's alternate screen and, with the mouse option off, xterm turns a wheel there into
cursor keys (shell history), so the drag cannot reach tmux's history as input. The engine runs it, in
the stream's order, as one tmux call on the session's active pane (`TerminalScroller`): lines > 0 is
`copy-mode -e` and that many lines back (a pane already in a mode scrolls on), < 0 forward in copy
mode only, 0 leaves copy mode (the frame sends it before typed input); a pane in its own alternate
screen and in no mode gets Up or Down keys instead, as xterm sends for a wheel. The count is clamped
to ±1000 and the target is the exact session. An engine without it (v0.1.3 and older) ignores the
tag. Whether the frame sends it (2026-12-03): yes when the engine says so in the terminal's SYN
reply, `{"scroll":true}` (engines after v0.1.4; the released v0.1.4 replies empty); else by the
engine's version as the dashboard has it, passed in the frame's `init` as `scroll` (true from
v0.1.4, false before, absent when the version cannot tell); and yes when it cannot tell, since a
wrong yes is a drag that does nothing and a wrong no would send the owner to reinstall. Only an
engine known to be older gets no scroll, and a note saying it needs v0.1.4 or newer (the
installer again: an older engine's `lem update` refuses v0.1.4). `scroll` is the dashboard's
word and only chooses between sending scrolls and showing that note: a frame told wrongly sends
messages the engine drops, or shows a note, and the engine checks nothing by it. The frame keeps
one scroll in flight: the next, summed, goes when the engine's output (tmux's redraw) arrives, or
150 ms after. A program that
tracks the mouse gets the drag as wheel reports instead (tmux passes its tracking out and the reports
in, mouse option off, measured on tmux 3.3a), with no engine involvement. The mouse option stays off:
on, it would make a desktop drag tmux's selection (Shift-drag for the browser's) and the right-click
tmux's menu.

**History (tag 6, Lem's own; 2026-12-04).** A history view in the frame, scrolled locally (notes
§S5). An engine that has it replies `{"scroll":true,"history":true}` to the terminal's SYN; the
frame sends tag 6 only then, and otherwise uses tag 5 as above. Request `[6][op u8][snap u32]
[from u32][lines u16]` (LE, exactly 12 bytes): open (snap 0, from 0), page (a snapshot's lines
from `from` back, newest first) or close (no answer); lines 1 to 1000. Answer `[6][op][snap u32]
[total u32][from u32][count u16][flags u8][text]`, at most 32768 bytes (one SWSP chunk), in request
order; flags 1 alt (the pane is in its alternate screen: no history view, the frame uses tag 5),
2 unavailable, 4 gone (no such snapshot now), 8 cut (older lines dropped). Open reads the session's
active pane once, `capture-pane -p -e -J -S - ; display-message -p '#{alternate_on} #{version}'`
with a fixed argv and the exact target (before tmux 3.3, whose `-J` writes each line out to the
pane's width, the lines' trailing spaces go), kept as that stream's snapshot (one per stream; a second open replaces
it); pages are cut from it, each starting from the default rendition (the SGR state at its first
line is prefixed), so a page renders alone. Bounds: the read keeps the last 4 MiB, at most 20000
lines (the kept lines copied out, so the 64 MiB counts what is held); 64 MiB of snapshots
engine-wide (over it, unavailable); two reads at a time and one every 250 ms engine-wide; one per
stream every 500 ms; four requests queued per stream, the rest dropped, but an open dropped is
answered unavailable at once. A snapshot is freed on close, after 10 minutes unused, or when the
stream ends; once tag 6 ends on a stream (its end, FIN, the lease's revocation) nothing more is
answered on it, not even a read already under way. The tag is served only on a terminal stream
attached under `terminal.attach` for that terminal, and the text is that pane's own history, which
the viewer can already reach in tmux's copy mode. The frame refuses an answer outside these rules,
keeps SGR only, drops every other escape, every control character and the bidi controls and
direction marks (U+202A-202E, U+2066-2069, U+200E-200F, U+061C, and U+200B), shows each line in cell
order (`unicode-bidi: isolate-override`, as xterm shows it), and puts the text in as text. An open
unanswered after 3 s falls back to tag 5. Output while the view is open: at the view's bottom
(nothing selected) the view closes, since it would look like the live screen it no longer is (so
with a program printing steadily, a view at its bottom closes on the next output); elsewhere Live
is marked, and the next input only goes live and is not sent: a key, a paste (whatever it is aimed
at), an IME's commit or a phone keyboard's text, dropped where xterm hands input on (onData), with
xterm's own replies (ESC first) still going. An engine without it (v0.1.4 and older) ignores the
tag and never advertises it.

**Program copy (2026-12-04; ADR-0003 §7 "How a copy leaves tmux").** tmux keeps `set-clipboard off`,
so it drops a program's OSC 52. While a terminal has at least one attachment that takes copies (its
SYN did not say `"copy":false`), the provider (`TerminalCopies`, tmux 3.2 or later) reads the raw
output of the panes of the window shown through `pipe-pane -O` (a fixed `[ -p FIFO ] && exec 3<>FIFO
>FIFO && exec 3<&- && exec cat`, which never waits for a reader, the FIFO in `copy/` of the engine's own
runtime directory, `%t/lem` under `lem-engine.service`, `0700`, made again whenever it is gone;
never a tmux client: since 2026-12-05, as control clients crash tmux 3.2 to 3.6, ADR-0003 §7), and
takes OSC 52 sets (never a query) from it; the Manager keeps those from a pane in
the session's current window, not behind another's zoom (`list-panes` on the exact session's
current window, per copy), and puts each into the output (tag 1) of that terminal's attachments
that take copies, as `ESC ] 52 ; c ; <base64> BEL`, between sequences, four a second at most, and
keeps none. The SYN reply says `"copy":true` where the engine carries copies. The watch is not an
attachment: it is not counted against the 8, and it ends with the last attachment that takes copies
(FIN, stop, revocation), and when the engine stops or dies (a pipe's `cat` then dies at its next
write, and tmux closes the pipe; what an engine leaves, the next one closes at its start, and each
reconciliation closes any pipe with a token no live watch holds). Its pipes are open only for 4 s
after each input of an attachment that takes copies (an attachment's arrival counts as one; a
watch started again waits for the next input), and a copy read from a pipe being closed, or after
that, is dropped whether or not tmux closed it; never over a pipe of the user's (ADR-0003 §7). An older engine ignores the SYN member and sends no copy; an older frame
sends no member and takes copies under its rules.

**Concurrent writers.** In the ALPHA only the owner attaches. Several control attachments from the owner's devices may type at once, which is ordinary tmux multi-client behaviour with `window-size latest`. There is no displacement.

### 4.2 App upstream resolution (ALPHA, `loopback`)

```go
type Target struct {
    Addr netip.AddrPort // always literal
}

type UpstreamResolver interface {
    Kind() resource.UpstreamKind
    Capabilities(ctx context.Context) Capabilities
    Validate(u resource.Upstream) error // on create and on load
    // Resolve returns not_resolvable for anything that is not exact; it never guesses.
    Resolve(ctx context.Context, u resource.Upstream) (Target, error)
}
```

**Changes to the fork's `HTTPHandler`/`WSHandler`** (built with `Target` set):

- In the per-request `CheckRedirect` [`http.go:520-540`], return `http.ErrUseLastResponse` unconditionally. The redirect goes back to the browser and `connTarget` never moves.
- Delete:
  - the probe redirect re-pointing and the probe itself [`:136-228`];
  - `allowRebind` [`:270-282`];
  - dynamic mode [`:701-745`] and `parseTargetFromPath`;
  - `Allow`;
  - the insecure TLS paths [`:299-303`] and `wsDialerInsecure` [`websocket.go:38-43`];
  - `localdns` from the slice.
- The scheme is fixed at `http`.

**Not built:** `HTTPLocal` and the dispatcher [`serve_scope.go:66-77`].

**SYN handling.** An `http`/`websocket` SYN, including one with no `type` [`session.go:176-178`], reaches only Lem's app wrapper. If it lacks a resource that resolves, it gets `not_found` and never reaches an in-process handler.

**Dial-time guard.** Every dial goes through a `net.Dialer` whose `Control` function independently requires:

1. the address is in `{127.0.0.1, ::1}`. This is a literal set, not read from the row, so a tampered row still cannot reach another host;
2. `addr:port` equals `Target.Addr`, port included, so even an in-process port move is refused;
3. on Linux, the listener UID (rule below) equals the row's pinned `ListenerUID`. Otherwise the stream fails with `502`, and reachability shows `foreign_listener`.

**Listener UID pinned at creation.**

- `app.create` looks up the current listener:
  - if its UID is the engine's, that UID is pinned;
  - if nothing is listening, the engine's UID is pinned;
  - if it is another UID, the operation fails `foreign_listener`, and `operation.result` carries that UID and its user name. Typical cases are a root-owned `docker-proxy` or a system service such as `ollama`.
- The owner approves another UID by re-submitting with `listener_uid` set to the UID shown (a new key). The dashboard shows the UID before asking.
- If a connect succeeds but no row matches (for example Docker DNAT with no userland proxy), the result reports `listener: none`. The owner can pin `listener_uid: "none"`, which then **requires** that no matching row exists.
- From then on, a different UID — or a row appearing where `none` was pinned — fails `foreign_listener`.
- With a UID pinned and **no** matching row, the dial is refused before connect (reported as
  unavailable; reachability `unreachable`). The engine does not connect to something it cannot
  attribute to the pinned UID. A Docker DNAT target, which has no row, needs the `none` pin.
- A local user who binds a freed port therefore cannot receive the owner's cookies, while existing services owned by other UIDs remain publishable with explicit approval.

**Row-matching rule.** Only `LISTEN` rows (`st == 0A`) on the same port count. For a dial to address `A`, the engine matches in this order, and the first precedence level with a match wins:

1. a row with exactly `A`, in the table for `A`'s family (`tcp` for `127.0.0.1`, `tcp6` for `::1`);
2. the same family's wildcard (`0.0.0.0` in `tcp`, `::` in `tcp6`);
3. only when `A` is IPv4: `tcp6` rows for `::` or `::ffff:127.0.0.1`. A dual-stack `[::]:P` socket serves `127.0.0.1:P` but appears only in `tcp6` (review 2, verified).

Two rules settle the remaining cases:

- If several rows match at the winning level with **different** UIDs (`SO_REUSEPORT`), the result is `foreign_listener` (ambiguous).
- The check runs in `Control`, before `connect`. The microsecond window between check and connect is accepted. Checking the established 4-tuple via `sock_diag` after connect would close it (LATER).

**Headers.**

- Strip `X-Lem-*`, `Forwarded`, `X-Forwarded-*` and hop-by-hop headers, including those nominated in `Connection`. The inputs are Lem's `filter_request_headers` [V `tunnel/http_proxy.py:212`] and p2claw's forwarder checklist.
- **Never add** any engine, dashboard or control-plane credential; this is the inverse of `http_proxy.py:610-617`.
- The fork's XFF handling is kept.

**LATER, `container` resolver.** It accepts only:

- a host binding on `127.0.0.1`/`::1` whose container port matches exactly; or
- the container's address on a Lem-owned network.

`0.0.0.0` bindings are `not_resolvable`. The dial guard's address set widens to that network only.

A host binding served by a root-owned `docker-proxy` goes through the same pinned-listener-UID approval as any other UID. Rootless Podman's `rootlessport`/`pasta` runs as the user and passes without approval.

*Amended 2026-12-04 ([ADR-0011](0011-publishing-apps.md) §6.4):* for a visitor connection the engine first strips any incoming `X-Forwarded-*` and `Lem-Visitor-*` headers, then sets `X-Forwarded-Proto: https`, `X-Forwarded-Host` and, for a "specific people" publication, `Lem-Visitor-Email` and `Lem-Visitor-Issuer`. They are trustworthy only because the upstream is loopback-only.
*Withdrawn 2026-12-08 with ADR-0011:* there are no visitor connections, so the engine sets none of these headers; the strip of `Lem-*` on every app request that ADR-0013 §3 F4 added stands on its own.

### 4.3 LATER: workloads (sketch; adds nothing to §4.1 or §4.2)

```go
type WorkloadProvider interface { // "native" (systemd-run --user), "container" (podman/docker compose)
    Capabilities(ctx context.Context) Capabilities // limits, isolation level, logs; missing ones are reported, not emulated
    Plan(ctx context.Context, spec WorkloadSpec) (Plan, error)
    Apply(ctx context.Context, id string, plan Plan) (WorkloadStatus, error) // idempotent; refuses an unapproved plan hash
    Stop(ctx context.Context, id string) error
    Observe(ctx context.Context, ids []string) (map[string]WorkloadStatus, []string, error)
    Logs(ctx context.Context, id string, tailBytes int) (io.ReadCloser, error) // stays on the machine
    Delete(ctx context.Context, id string, retainVolumes bool) error
    TerminalProvider() TerminalProvider
    UpstreamResolver() UpstreamResolver
}
```

- Container ports are rewritten to bind `127.0.0.1`.
- The engine socket and `%t` are never mounted into a workload.
- Rootful Docker is reported as host-equivalent and needs owner consent.

### 4.4 App discovery (added 2026-12-06)

Connect an app lists the ports the machine could serve, so the owner picks one instead of
remembering it. The manual port field stays. The operation is `app.discover`
(`docs/protocol/messages.md`).

**What it is.**

- An owner operation on the machine, with its own action `app.discover`. An `app.create`
  permit does not admit it. The control plane refuses anyone but the owner, a guest holding an
  active share included, with the uniform `not_found` (`TestSECUREAppDiscoverGuestWithShare`).
  Guests are refused again at the verifier (owner only) and at `admitGrant`, where no share role
  holds the action. A bad `reply_key` is refused before any table is read or any title server
  dialled (`TestSECUREAppDiscoverRefused` counts the scans).
- It runs only when asked: once when the dialog opens on a machine, and again only when the owner
  presses Refresh. Nothing runs in the background, nothing polls, and a re-render or focus does
  not ask again. It writes no operation record, idempotency entry, state or cache; a resend scans
  again. The journal records that the owner asked and the outcome, never the list.
- It is not read-only. Three things are true of it:
  - Listing reads tables only.
  - Titles make one HTTP `GET /` to each of the owner's own listeners that is not on the skip
    list (below), each time the dialog is opened or refreshed.
  - A listener that serves one client only can be used up by that request: `nc -l 9000 > file`
    for a pending transfer, or a debugger or language server waiting for its client
    (`debugpy --listen 5678 --wait-for-client`). The engine becomes that client, sends its
    `GET /` and closes. The dialog says so in one line: "Lem sends one request to each of your
    own local servers to read its page title."
- It grants nothing. Picking an entry fills the port field. Connecting it is `app.create`
  with every check of §4.2, and another user's listener still asks the owner first. There is no
  batch create.

**What it lists.**

- It reads the same tables as the dial guard (`/proc/net/tcp*`, darwin `pcblist_n`) and applies
  the same row-matching rule. So a port is listed exactly when a dial to `127.0.0.1` or `::1`
  would find a `LISTEN` row: loopback and wildcard binds only.
- It leaves out ports that are already apps on the machine, and the engine's own sockets.
  - Linux: the socket inodes in `/proc/self/fd`.
  - darwin: `so_last_pid` or `so_e_pid`.
- Each entry carries:
  - `port`.
  - `addr`: the address `app.create` would pin, by §3.3's precedence, with "a listener row"
    standing in for "answers a connect".
  - `foreign`: whether the listener belongs to another user. When exactly one other user
    listens, `uid` and that user's `user` name are given.
  - For the engine user's own listeners only: `process`, the name only (Linux `comm`, darwin
    `p_comm`; never a command line, argument, environment or path), and `title`.
- A name or title that cannot be had is left out, and never fails the scan.
- User-name lookups are bounded: they can block on network NSS (sssd or LDAP down), so one
  scan's lookups share a 1 s budget, at most one runs per UID at a time, and past the budget
  an entry carries its `uid` with no name; the dashboard shows the bare UID. Test:
  `TestDiscoverUserLookupBounded`.
- Bounds:
  - at most 200 entries, with `truncated`. The engine user's own listeners are kept first, then
    other users' by lowest port, so another local user who binds 200 low ports cannot push the
    owner's own servers out of the list. The dashboard shows the owner's own first. Test:
    `TestDiscoverKeepsOwnListenersFirst` (201 foreign rows below one own row still list it);
  - names of 1 to 64 printable ASCII characters;
  - the Linux name scan stops after 8192 processes and 65536 fd links.
- A table that cannot be read or does not parse fails the scan (`internal`), as it fails the
  guard. The engine never answers from a partial view.

**Page titles (the owner's decision of 2026-12-06).** So that two Node servers can be told
apart, each entry of the engine user's own shows its page title.

- *On request only.* The titles are fetched within the same `app.discover` call. There is no
  per-entry follow-up, no background fetch, and nothing is cached or stored.
- *Own listeners only.* Another user's listener is never connected to before the owner approves
  it, as `app.create` requires. Two controls hold this: the scan skips foreign rows, and the
  guard's pin refuses them. Tests: `TestSECUREDiscoverTitleSkipsForeignRows` tests the skip
  alone, with a dialer that would connect anything; `TestSECUREDiscoverNeverDialsAForeignListener`
  tests both end to end (a foreign-UID listener records zero accepts).
- *A skip list, a courtesy and not a control.* Listeners on one table in `loopback/title.go`
  (`titleSkipList`) are listed but get no request, so no title.
  - Ports: 22, 25, 53, 110, 143, 465, 587, 993, 995 (SSH, mail, DNS), 3306, 5432, 6379, 11211,
    27017 (databases and caches), 5678 (debugpy), 9229, 9230 (Node.js inspector), 2375, 2376
    (Docker API).
  - Process names, matched exactly when the scan could read one: `sshd`, `redis-server`,
    `postgres`, `mysqld`, `mariadbd`, `mongod`, `memcached`, `nc` (and `nc.openbsd`,
    `nc.traditional`), `ncat`, `netcat`, `socat`, `debugpy`, `dlv`, `gdbserver`, `gopls`,
    `rust-analyzer`, `clangd`. Language servers run under an interpreter (node, python, java)
    cannot be named reliably by process name and are not on it.
  - It spares the common cases (Redis logs an HTTP request as an attack; a debugger waiting for
    its client). A service on another port under another name is still asked. Test:
    `TestDiscoverTitleSkipList`.
- *Through the dial guard.* Each connection uses `loopback.Guard.Dialer`, pinned to the engine's
  UID, which re-reads the tables at dial time. There is no second dialer. Test:
  `TestSECUREDiscoverTitleDialsThroughTheGuard` makes the tables show another UID at dial time.
  The listener must see no connection, so a bypassed or removed guard fails the test.
- *One fixed request.* Exactly these bytes:
  `GET / HTTP/1.1`, `Host: <loopback addr>:<port>`, `User-Agent: lem-engine-discovery`,
  `Accept: text/html`, `Connection: close`. There are no cookies, credentials or body, no
  other method or path, and no client certificate. There is no TLS either: the app upstream is
  plain HTTP only (§4.2), so a TLS port gets no title. Test: `TestDiscoverTitle` compares the
  request byte for byte.
- *No redirect is followed.* Only a 2xx answer gives a title. Test:
  `TestDiscoverTitleFollowsNoRedirect` checks that the redirect's target sees no connection.
- *Bounds.*
  - 1.5 s per port, for the connect and the answer together;
  - at most 64 KiB read;
  - 8 ports at once;
  - the whole fetch ends at 5 s, after which the remaining entries have no title.
  - Tests: `TestDiscoverTitleBounds`, with a server that never answers, one that streams
    forever, and one that is not HTTP; `TestDiscoverTitleReadCap` (a `<title>` after 64 KiB of
    padding gives none); `TestDiscoverTitleDeadline` (nine silent servers end at the overall
    deadline, not after two rounds of the per-port timeout); `TestDiscoverTitleConcurrency`
    (twenty silent servers, at most eight connections open at once).
- *Checked again after the answer.* The guard checks the listener before `connect()`, which
  leaves a short window in which another process can bind the port (the same window as the app
  proxy's). After the answer is read, the port's row is read again, and the title is kept only
  if the listener is still the engine user's alone and, on Linux, the same socket (inode) the
  scan saw. So another user cannot pass a title off as the owner's. Test:
  `TestDiscoverTitleRechecksTheListener`.
- *The title is untrusted.*
  - Only the first `<title>` is read, and entities are decoded.
  - Control, bidi and invisible characters are removed (the wire text format's rule), as are
    every format character and the blank fillers (U+034F, U+115F, U+1160, U+17B4, U+17B5,
    U+3164, U+FFA0, the rest of Unicode's Other_Default_Ignorable_Code_Point, variation
    selectors and U+2800). Whitespace collapses, and a title that is empty after this is
    absent.
  - It is cut at 80 characters and 120 bytes.
  - The contract types it as `text`, at most 120 bytes, and the dashboard checks it.
  - The dashboard renders it as React text only. There is no `dangerouslySetInnerHTML` and no
    link built from it.
  - Tests: `TestDiscoverTitle`, `TestCleanTitle`, the contract tests in
    `wire/discovery_test.go`, `lem-wire.test.mjs`, and the dialog's `[secure]` vitest.
- *Failure is no title.* An answer that is not HTTP, that has no title, or that ends in an error
  or a timeout gives an entry without a title. The scan never fails for one.

**Where the answer goes (a deviation from "answer only end to end").** No end-to-end channel
exists between the dashboard and the engine: an operation's result travels through the control
plane (operation.result, then signaling operation.result). The list of a machine's ports, its
users and its program names is the owner's alone, so the answer is sealed to the requesting page.

- The dashboard makes a non-extractable P-256 key pair for each request and puts the public key
  in the document (`reply_key`).
- The engine seals its answer to it:
  - ECDH with a fresh ephemeral key;
  - HKDF-SHA256 with salt `E ‖ R`, info `lem-app-discover-v1 ‖ 0x00 ‖ key`, 44 bytes;
  - AES-256-GCM with the first 32 bytes as the key and the last 12 as the nonce.
- The control plane relays `sealed` as bytes, on `app.discover`'s result only. Vectors:
  `protocol/app-discover-v1-vectors.json`, checked by Go, by `lem-wire.js` (the contract) and by
  the dashboard's WebCrypto code.
- What the seal protects against: a passive or honest-but-curious control plane, meaning the
  relay, its logs, its database, and operators reading traffic. They cannot read the list.
- What it does not protect against: an active, compromised control plane. It gives neither
  confidentiality nor integrity against one.
  - The CP holds the operation-permit signing key, so it can mint its own `app.discover` with
    its own `reply_key` and read the answer, with no page involved. It also serves the
    dashboard's code, so it could swap the page's key.
  - The seal authenticates nothing about the sender. The CP sees `reply_key` in the clear
    request, so it can seal a forged list to the page, which opens and shows it.
  - This is ADR-0002's "compromised CP: full owner authority": a CP that can mint
    `terminal.create` can already run `ss -ltnp`.
- Residual: size and timing. The answer is not padded. The CP sees its length, which gives
  roughly the number of entries and the lengths of their names and titles, and its latency,
  which shows how many own listeners answered slowly. Over time it can see that a new server
  started on a machine. Low sensitivity; accepted.

**Version.** `operation.result` gains a member, so app discovery is control version 3.

- The engine offers `[1, 2, 3]`.
- Versions are cumulative, and the control plane offers 2 and 3 only with sharing on. So with
  sharing off the session stays at 1, and `app.discover` is refused as `engine_outdated` before
  anything is sent.
- The verifier also refuses `app.discover` on a session that did not negotiate 3.
- The dashboard hides the list when the engine is known to be older (`v0.1.8`), and on
  `engine_outdated`, `not_found`, or `bad_request` (a control plane older than `app.discover`
  does not know the kind). The dialog is then exactly as before.

## 5. State machines (ALPHA)

```mermaid
stateDiagram-v2
    direction LR
    state "Terminal" as T {
        [*] --> starting: terminal.create (row persisted first)
        starting --> running: new-session ok
        starting --> failed: new-session error, or interrupted
        running --> stopping: terminal.stop
        stopping --> stopped
        running --> exited: no live pane, or session gone with the same server PID
        running --> lost: boot_id changed, or new server pid without lem-id
        running --> running: tmux unavailable (flag only)
    }
```

```mermaid
stateDiagram-v2
    state "App route" as A {
        [*] --> published: app.create (validated, persisted)
        published --> published: probe reachable / unreachable / foreign_listener
        published --> quarantined: fails Validate on load
        published --> [*]: app.delete (streams closed)
        quarantined --> [*]: app.delete
    }
```

```mermaid
stateDiagram-v2
    state "Operation" as O {
        [*] --> queued
        queued --> running
        running --> succeeded
        running --> failed
        queued --> failed: engine restart (interrupted)
        running --> succeeded: restart, Observe shows target reached
        running --> failed: restart, interrupted
    }
```

## 6. Authorisation inside the engine

### 6.1 What the router needs from ADR-0002

The permit format, signatures, replay protection, binding, and how many resources a permit covers all belong to ADR-0002. The engine consumes only this:

```go
package authz

type Principal struct{ Issuer, Subject, Tenant string }

type Action string

const (
    ActTerminalCreate Action = "terminal.create" // target: machine
    ActTerminalStop   Action = "terminal.stop"
    ActTerminalAttach Action = "terminal.attach"
    ActAppCreate      Action = "app.create" // target: machine
    ActAppDelete      Action = "app.delete"
    ActAppOpen        Action = "app.open"
)

type Scope struct {
    Resource resource.Ref // or {Kind:"machine", ID:<machine id>}
    Actions  []Action
}

type Grant struct {
    PermitID    string
    Principal   Principal
    Machine     string
    Scopes      []Scope
    NotAfter    time.Time
    PolicyEpoch uint64
}

type Lease interface {
    Grant() (Grant, bool)  // false once revoked or expired
    Done() <-chan struct{} // closed on revocation or expiry
}

type Verifier interface {
    // ForConnection is a new hook replacing peer.Connection.Authorize(code) (connection.go:93-103).
    ForConnection(evidence []byte, binding ConnBinding) (Lease, error)
    // ForOperation must check that the permit binds exactly this key and this RequestHash.
    // The engine computes reqHash itself over the request bytes it received (§9), before parsing them.
    ForOperation(evidence []byte, opKey string, reqHash [32]byte) (Grant, error)
    Owner() Principal // pinned at enrollment
}
```

### 6.2 Policy epoch and revocation state (ALPHA)

The engine persists, in `state.json`:

- `policy_epoch_max`;
- `revoked: [{permit_id, not_after}]`, pruned once `not_after` has passed.

Rules:

- `hello_ack.policy_epoch` and `policy.revoke.epoch` only ever **raise** `policy_epoch_max`.
- A grant with `PolicyEpoch < policy_epoch_max`, or a revoked `PermitID`, is refused at verification. This applies after a restart too, so a browser holding a revoked permit cannot reconnect.
- Leases use the engine's own clock. `hello_ack.server_time` is informational only, and never used in lease checks.
- **Recovering from a runaway epoch.** If a control-plane bug sends an epoch so high that every new permit is refused, the ALPHA has no local CLI to fix it. Recovery is re-enrolment, which creates a fresh state directory. A bound on epoch jumps, and a local reset command, are P5.

### 6.3 Admission (ALPHA, owner-only)

**Streams.** SYN fields by purpose:

- `terminal`: `{type:"terminal", resource:"trm_…", mode:"control", cols, rows}`;
- `http`: `{type:"http", resource:"app_…", method, pathname, headers}`;
- `websocket`: `{type:"websocket", resource:"app_…", pathname, headers}`.

*Erratum (ADR-0003 revision 2).* The `websocket` open carries the request headers the upstream
needs, filtered as for `http` (§4.2): `cookie` (from the resource origin's jar), `origin` and
`sec-websocket-protocol`. The engine dials with them and returns the selected subprotocol to the
browser. For `http` and `websocket`, the engine sends the route's literal upstream address
(`Target.Addr`) as `Host`, as the fork already does [V `http.go:500`].

*Ruling (architect, review 1): `Origin`.* For `http` and `websocket` the engine applies ADR-0003 §6.2's
`Origin` rule, in `loopback.Upstream`:
- **Own origin.** The app's own origin is computed from the engine's configuration and the lease's
  principal and single resource, never from the stream open.
- **Rewrite.** An exactly matching `Origin`, and the origin part of a same-origin `Referer`, become
  the upstream's own origin, `http://<Target.Addr>`.
- **Refuse.** An unsafe method or WebSocket upgrade with any other `Origin` present (`null`
  included) is refused before the dial, with `permission_denied` (a 403 for the browser). A
  method-override header (`X-HTTP-Method-Override`, `X-Method-Override`, `X-HTTP-Method`) makes
  any method unsafe.
- **Pass.** A safe method with a foreign `Origin`, and any request without one, are forwarded
  unchanged.

```go
func (r *Router) AdmitStream(l authz.Lease, typ string, res resource.Ref, mode AttachMode) (Binding, error)
func (r *Router) AdmitOp(g authz.Grant, kind OpKind, target resource.Ref) error
```

Both run the same checks in order:

1. The lease or grant is live: not expired, not revoked, epoch current.
2. `Principal == Verifier.Owner()`.
3. `target` (or the machine, for `*.create`) is in `Scopes`.
4. The action for the purpose or operation kind is in that scope:
   - a `terminal` stream needs `terminal.attach`;
   - an `http`/`websocket` stream needs `app.open`;
   - each operation kind needs the action of the same name.
5. The resource exists, is active, and its kind matches.
6. The provider can attach or resolve it.

**Failures in steps 1–5** give `not_found` and are indistinguishable from a missing resource. For streams the reset bytes are identical; for operations, `operation.result` carries `not_found`. A non-owner therefore learns nothing. **Step 6** returns its specific code, because the owner is entitled to know that tmux is unavailable.

In the ALPHA, `mode` must be `control`; `view` gives `unsupported`.

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §6.3, §7.2; [ADR-0011](0011-publishing-apps.md) §8.2):* `view` is supported for a grantee holding `terminal.view` or `terminal.attach`, with the three independent layers of ADR-0010 §7.2. Step 2 admits, besides the owner, a grantee whose `grt` names a live grant in the engine's list for that user, resource and action, and a visitor (`lem-visit+jwt`) for `app.visit`, which is `http` and `websocket` only, under a publication's grant. Every SYN re-checks the grant. `policy.revoke{grants}` changes local state only by removing grants, so the one-way rule below still holds for anything that adds access. The app state `published` (§5) means registered with the engine; it is not a publication.
*Withdrawn in part 2026-12-08 with ADR-0011:* the visitor (`lem-visit+jwt`, `app.visit`) is not planned; step 2 admits the owner and a grantee with a live grant only.

When `Lease.Done()` fires, or a resource is stopped or deleted, every affected stream is closed, and so are the attach processes behind them (§4.1.3). The pattern is the fork's `pollPeers` [V `serve_peer.go:157`], driven by events instead of a timer.

**One-way inventory.** `inventory.ack` carries `seq` and nothing else, so no control-plane message changes local state except an operation that passed `AdmitOp`. This is the inverse of `coord_conn.rs:778`.

**What this does not protect against.** A control plane that can sign owner permits can do anything the owner can. Owner-only admission defends against control-plane *bugs*, such as tenant mix-ups or a permit issued to the wrong principal. It does not defend against compromise of the signing key; ADR-0002 owns that residual trust.

### 6.4 LATER: sharing (note only)

Sharing is post-alpha and is enabled from the dashboard (decision 8). Adding it means:

- an additive per-resource audience field;
- non-owner principals at step 2;
- `terminal.view` with `AttachView`.

What protects a share raised from the dashboard — an owner-signed intent in ADR-0002, or plain trust in the control plane — is decided then, and stated as such.

Facts that bind that design, from review 1:

- **A read-only tmux client can still run `switch-client` key bindings** (`man tmux`, attach-session). Only the transport's `ViewOnly` confines a viewer to the granted session, so view mode needs `ViewOnly` plus a key table for view clients with no bindings.
- **A shared `control` attachment is owner authority on that machine.** The shell runs as the owner's UID and can reach the tmux and engine sockets.

*Amended 2026-12-04:* decided by [ADR-0010](0010-sharing-between-users.md): engine-held grants added only by the owner operation `share.grant`, removed by `policy.revoke{grants}`; the CP can revoke, never grant. Publications ([ADR-0011](0011-publishing-apps.md)) are grants in the same list. Both facts above bind ADR-0010 §7.1-§7.2.
*Withdrawn in part 2026-12-08 with ADR-0011:* there are no publications; the list holds shares only.

### 6.5 Stream limits (ALPHA; added at integration, made fair after it)

Admission bounds *what* a connection may reach, not *how much* of it at once. A connection's peer
can be hostile script in the app's own origin (ADR-0003 §7), and every connection carries exactly
one resource, so the host bounds what each connection, each resource and the apps together hold:

| Limit | Value | Applies to | Over it |
|---|---|---|---|
| Open streams per connection | 64 | every connection | the SYN is refused |
| Received, not yet taken, per stream | 1 MiB | every stream | the SWSP v4 window (unchanged) |
| … per connection | 16 MiB | every connection | the frame's stream is reset |
| Open streams per resource, all its connections | 128 | every resource | the SYN is refused |
| Received, not yet taken, per resource | 16 MiB | every resource | the frame's stream is reset |
| Open app streams per engine | 512 | app connections only | a new app SYN is refused |
| Received, not yet taken, all app connections | 64 MiB | app connections only | a new app SYN is refused |
| … hard ceiling | 128 MiB | app connections only | a frame that would pass it resets its stream, unless the stream holds under 64 KiB |

Why these: each stream runs a goroutine and, for an app, holds an upstream connection; 512 app
streams keep the engine at half of the usual 1024 descriptors (`RLIMIT_NOFILE`'s default soft
limit). The resource limits make a resource open in many tabs exhaust only itself: one app's tabs
can hold at most 16 MiB, whatever their number. Terminal connections are outside the engine-wide
limits, so no app traffic can refuse a terminal's new stream or its input; terminals are bounded by
their connection and resource limits, and only the owner's permits open them. The soft 64 MiB
refuses new app streams; the hard ceiling bounds the total, because 32 of the owner's apps, each
opening its 16 streams before filling them, would otherwise reach 512 windows (512 MiB). A frame
is refused at the ceiling only once its stream holds 64 KiB, two full frames, so an admitted stream
always has a floor (a request's headers and a first piece of body) and is never starved outright by
other apps' input; a stream whose handler keeps taking its data stays under the floor and is never
refused. App input is at most 128 MiB plus 512 floors of 64 KiB: 160 MiB. Several hostile apps
together can still refuse each other's (and other apps') new streams; no app can refuse a terminal
anything.

Known and accepted for the alpha:

- **`busy` is a weak cross-app activity signal.** Within one resource it reflects only that
  resource's own tabs, but an app's script whose new streams get `busy` from the engine-wide limits
  learns that the owner's apps together are near 512 streams or 64 MiB. It is between the owner's
  own apps, and says nothing of what they are.
- **Terminal attachments are bounded per terminal, not per person.** A terminal's streams hold at
  most 8 live attachments (`MaxAttachments`) of up to 16 MiB each per connection, so 8 × 16 MiB per
  terminal, up to `MaxResources` terminals, outside the engine-wide limits. Only the owner's permits
  open terminals today; when sharing arrives (§6.4), a per-principal budget is needed, or a guest
  with a terminal grant sits outside every engine-wide limit.

A refused SYN is reset with `{code: "busy", message: "busy"}` before admission, so it costs no
provider work and no upstream connection. A frame over a byte limit resets its own stream with the
same `busy`. The reset names no limit, and nothing of other connections beyond the signal above.
Slots and bytes are given back when the stream ends, however it ends; a resource's budget exists
only while one of its connections does.

*Amended 2026-12-04 ([ADR-0011](0011-publishing-apps.md) §6.7):* visitor connections get a separate pool, which can never refuse the owner a stream, nor one publication another publication's share; its connection counts come from the entitlement carried in the publication's grant.
*Withdrawn 2026-12-08 with ADR-0011:* there are no visitor connections and no visitor pool; the limits above hold as written, with ADR-0013's per-user pools for guests.

## 7. Error taxonomy (ALPHA)

```go
type Code string

const (
    ErrNotFound            Code = "not_found" // also every non-owner or unauthorised case (§6.3 steps 1-5)
    ErrPermissionDenied    Code = "permission_denied" // P5 local API only
    ErrInvalidArgument     Code = "invalid_argument"
    ErrUnsupported         Code = "unsupported"
    ErrUnavailable         Code = "unavailable" // tmux unreachable; retryable
    ErrNotResolvable       Code = "not_resolvable"
    ErrForeignListener     Code = "foreign_listener"
    ErrBusy                Code = "busy"
    ErrIdempotencyMismatch Code = "idempotency_mismatch"
    ErrInterrupted         Code = "interrupted"
    ErrStateUnavailable    Code = "state_unavailable" // newer-schema state
    ErrTooLarge            Code = "too_large"
    ErrNameTaken           Code = "name_taken" // the name is held by another resource of the kind (amended 2026-12-03, notes H)
    ErrInternal            Code = "internal"
)

type Error struct {
    Code      Code   `json:"code"`
    Message   string `json:"message"` // fixed text written by the engine; safe for the control plane
    Retryable bool   `json:"retryable"`
    Detail    string `json:"-"` // stderr etc.; local journal only
}
```

## 8. Engine-local durable state (ALPHA)

**Location.** `$XDG_STATE_HOME/lem/` (default `~/.local/state/lem/`), mode 0700.

- The engine refuses to start if the directory belongs to another UID, or if `euid == 0`.
- It never touches `~/.lem/`.
- The ADR-0002 key material lives here too.

**File.** `state.json`:

```json
{"schema": 1, "state_id": "...", "inventory_seq": 0, "policy_epoch_max": 0, "revoked": [], "resources": [], "operations": []}
```

`state_id` is 128 random bits, generated when the file is created.

**Write sequence.**

1. `open(state.json.tmp, O_CREAT|O_TRUNC|O_WRONLY|O_NOFOLLOW, 0600)`.
2. `fchmod 0600`, in case the temp file already existed with another mode.
3. Write, `fsync`, `rename`, then `fsync` the directory.
4. Swap the in-memory copy only after the rename succeeds.

Every state transition is persisted.

**Schema check before the full decode.** The engine first decodes only `{"schema": N}`.

- If `N` is newer than the binary knows, the file is **never** renamed or rewritten. The engine runs degraded with `degraded:"newer_schema"`: streams and operations fail with `state_unavailable`.
- A row that fails `Validate` is quarantined: kept on disk, not served, reported in the journal.
- If the file is corrupt, it is renamed to `state.json.corrupt.<ts>`.

**State loss** means the key material is present but `state.json` is missing or corrupt. The engine then:

1. creates a fresh state with a **new `state_id`**;
2. **adopts** every session whose name parses strictly as `lem-trm_<26-char Crockford ULID>` as an owner terminal with `recovered: true` and label `recovered`, or `recovered 2`, `recovered 3`, … when that name is held (amended 2026-12-03, notes H). The ID is taken from the name, and any other name is ignored. Live shells stay reachable instead of becoming orphans forever;
3. sends `hello{degraded:"state_lost"}`.

App routes cannot be recovered; nothing on the host records them.

**The control-plane contract** that this design depends on, tested by T37:

- A snapshot never deletes or garbage-collects anything.
- On a changed `state_id`, resources in the previous view that are absent from the new snapshot become `unknown` until the owner dismisses them.
- **An ID that reappears** under the new `state_id`, as an adopted `trm_…` will, is the **same** resource. The control plane merges it: the new snapshot's fields win, `recovered: true` is shown, and the `unknown` entry for that ID is cleared. A resource is never displayed twice.

**Why a new `state_id` replaces p2claw's guard.** The control plane must treat a changed `state_id` as "the engine lost its state", under the rules above. p2claw's degraded-empty guard instead withholds the announcement until a mutation, and that does not work here (Appendix A).

**Reconciler.**

- Runs at start (before operations are accepted), every 30 s, and after each operation.
- Calls `Observe` once per kind.
- If anything changed, bumps `inventory_seq` and sends a snapshot, debounced to 1 s.
- It never restarts a terminal, and never kills a session that has a live pane.

**Across an engine restart:**

- *Survives:* resources, operations, the epoch and revocations, and the shells themselves.
- *Does not survive:* connections, attachments and leases.

## 9. Control messages (ALPHA)

The transport and its authentication are ADR-0002's (`WSS /v1/engine/control`).

**Envelope.** `{"v":1,"type":…,"id":<ulid>}`. A message is at most 256 KiB, and a snapshot at most 1,000 resources.

- An oversize message is dropped and the connection is closed with 4002.
- Unknown types and unknown members are **rejected**: the connection is closed with 4002, as is a
  message whose `v` is not the negotiated version. This matches ADR-0003 §5 and the wire contract
  (`docs/protocol/messages.md`), and it is safe because the version is negotiated:
  - `hello.proto` lists the versions the engine speaks and always contains 1;
  - `hello_ack.proto` is the CP's choice;
  - after `hello_ack`, both ends send only that version's types and members;
  - `auth.*`, `hello` and `hello_ack` are frozen at v1 forever. `hello_ack` is included because it is
    sent before the chosen version takes effect. *The freeze takes effect at the first release.
    Until then v1 itself may still be amended, and was once: `hello_ack` gained `origin_suffix` and
    `origin_port` during integration, on the ground that nothing had been released (ADR-0002
    implementation notes N1).*
- When no version is common, the CP closes with 4003 instead of sending `hello_ack`. An engine given a
  version it did not list also closes with 4003. The engine then retries on its normal backoff, which
  a 4003 session never resets.
- Close codes: 4000 reauth, 4001 any authentication failure (unknown machine included),
  4002 protocol, 4003 no common version, 4009 superseded, 4010 revoked.

| Type | Direction | Fields (exhaustive) |
|---|---|---|
| `hello` | A→C | `engine_version`, `proto` (versions spoken, always containing 1), `machine_id`, `state_id`, `inventory_seq`, `degraded?`, `capabilities` |
| `hello_ack` | C→A | `proto` (the chosen version), `server_time` (anchors CP time for permit checks, ADR-0002 §7.3; never for leases), `policy_epoch` |
| `heartbeat` | both | `ts` |
| `inventory.snapshot` | A→C | `state_id`, `seq`, `resources:[InventoryItem]`. Replaces the control plane's *view*; it is never a delete instruction. |
| `inventory.ack` | C→A | `seq` |
| `operation.request` | C→A | `request`, `permit`. `request` carries the operation request document, which holds `key`, `kind`, `target` and `args` (below). |
| `operation.result` | A→C | `request_id` (the `operation.request` envelope `id`), `key?` (absent when the request was refused before its key was known), `op_id?`, `state`, `target?`, `error?:{code,message,retryable,listener?}`, `reason?`. Sent on accept (`queued`/`running`) and on finish. `listener` is `{uid, user?}` or `"none"`, for `foreign_listener` only (§4.2). `reason` is the ADR-0002 §8.3 audit code of a refused permit or document, which the CP never relays. |
| `policy.revoke` | C→A | `epoch`, `permit_ids[]` |
| `disconnect` | both | `code`, `reason` |

**Operation request document and RequestHash** (ADR-0002 §8.2):

- The operation request is one JSON document, `{key, kind, target, args}`. The control plane treats
  it as opaque bytes. It computes `rqh = SHA-256(D("lem-op-request-v1") ‖ raw request bytes)` and
  puts `rqh` in the operation permit.
- It relays those exact bytes unchanged, as the base64url string `request`, so that no JSON
  re-serialisation can alter them.
- The engine hashes the bytes it received and verifies the permit against that hash. Only then does
  it parse the document, strictly:
  - one object, at most 16 KiB;
  - no member duplicated, even under ASCII case folding (`"key"` and `"Key"` collide);
  - exactly the members `key`, `kind`, `target` and `args`, with `target` exactly `{kind, id}` and
    `args` an object.
- The document must agree with the permit:
  - `key == opk` and `kind == act`;
  - `target == res`. For the two `*.create` kinds, the target is `{kind:"machine", id:<this machine>}`
    and the engine generates the new resource's ID.
- The engine acts only on the document as `ForOperationRequest` returns it, never on its own
  decoding of the bytes. A struct decoder would match `"Key"` to `key`.
- The idempotency key and the target live inside the document, so the hash covers them. There is no
  canonical form, so "absent versus empty", lists, maps and Unicode need no rule.
- **A resend** carries the same request bytes and the same idempotency key under a fresh operation
  permit with the same `rqh`. The old permit's `jti` is spent, so the engine refuses the old permit
  as a replay. The new one returns the existing operation by key and hash (§3.4).
- `internal/protocol` implements this as `RequestHash` and `PermitVerifier.ForOperationRequest`.

`operation.request` `args` by kind:

- `terminal.create`: `{label, cols, rows, cwd?}`;
- `app.create`: `{label, port, addr?, listener_uid?}`;
- `*.stop` / `*.delete`: `{}`.

`InventoryItem` is an allowlist; nothing outside it leaves the engine:

- common: `ref`, `label`, `recovered`, `created_at`, `updated_at`;
- terminal: `state`, `exit_code?`, `attached`, `last_attached_at?`, `unavailable`;
- app: `upstream:{kind, port, family:"v4"|"v6"}`, `published`, `reachability`.

**Never sent:** cwd, argv, environment, tmux names, PIDs, terminal bytes, HTTP content or paths, stderr, `Error.Detail`.

**Local journal.** `journal.log` (0600, kept 30 days, rotated at 10 MiB to `.1` and `.2`, so at most 30 MiB) records every operation with its args, its principal, admission decisions (resource, action, outcome, permit ID) and error detail. An admitted `app.open`, one per HTTP request, is journalled once per lease (permit and resource); every refusal is journalled. Terminal bytes never reach the journal or journald: the mirrors are nil (§4.1.3).

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §6.2, [ADR-0011](0011-publishing-apps.md) §8.3):* `policy.revoke` gains `grants`; `inventory.snapshot` gains `grants` (publications included) and, on terminals, `attached_by`; `share.grant` and the visitor permit arrive. Each comes in a new `proto` version (sharing's, then publishing's), never as a new `hello` capability, since `hello` is frozen at v1.
*Withdrawn in part 2026-12-08 with ADR-0011:* sharing's version stands; the visitor permit and publishing's `proto` version are not planned.

## 10. Local API and `lem` CLI (P5; not in the ALPHA)

In the ALPHA the only management path is the dashboard, through §9. That path has to exist for terminals anyway, so it is the smallest way to publish a port (§2.4). The contract below is fixed now so that P5 changes no ALPHA interface: local requests become operations with `Principal="local:uid=N"`, and go through the same queue and the same validation.

**Socket.**

- `$XDG_RUNTIME_DIR/lem/engine.sock` (`RuntimeDirectory=lem`, 0700, socket 0600). The engine refuses to start if the directory belongs to another UID or `XDG_RUNTIME_DIR` is unset.
- A stale socket is removed only after a failed connect probe.

**Peer check.**

- `SO_PEERCRED` UID must equal the engine's UID, **and** `/proc/<peer pid>/ns/user` must equal the engine's own. Otherwise the connection is closed before any byte is read. The namespace check refuses a rootless container whose root maps to the owner's UID.
- Bodies are capped at 64 KiB. There is a 5 s header timeout and at most 32 connections.

**Routes.**

- `GET /v1/status`, `GET /v1/capabilities`;
- `GET|POST /v1/terminals`, `GET|DELETE /v1/terminals/{id}`;
- `GET|POST /v1/apps`, `GET|DELETE /v1/apps/{id}`;
- `GET /v1/operations/{id}`.

Behaviour:

- Mutations take `Idempotency-Key`.
- Responses are `{operation, resource, sync}`, where `sync` is `acked` or `pending` (p2claw's ack-or-pending [V `local_api.rs:700-760`]). The control plane can neither reject nor roll back a local write.
- Errors are `application/problem+json` with `code`.

**CLI.** `lem engine run` is the daemon; the rest are thin clients with `--json`:

- `lem status`;
- `lem terminal new|list|stop`;
- `lem app expose --port N [--addr …]`, `lem app list|unexpose`;
- `lem op show`.

**What "same local user = owner" does not defend (decision 9), stated plainly:**

- Any process running as the owner's UID in the host's user namespace has full owner authority: malware, a coding engine, an editor plugin. That includes publishing loopback ports and creating shells.
- That process can also bypass the engine entirely. It can attach to `%t/lem-tmux/tmux.sock` directly (tmux 3.2 has no per-client access control), read `state.json`, and read the key material.
- A rootless container or toolbox that **mounts `$XDG_RUNTIME_DIR` or `$HOME`** reaches the tmux socket and the state directory directly, whatever the namespace check on `engine.sock` does.
- Lem never mounts `%t` or the state directory into its own (LATER) workloads, but it cannot police other tools.
- Narrower authority for a local engine means a different UID, or a Lem container workspace without those mounts.

## 11. Privilege model

- **User only.**
  - The engine and `lem-tmux.service` run as the user under `systemd --user`.
  - The engine refuses `euid == 0`, never runs `sudo`, and has no setuid helper.
  - Shells run as the user.
- **Linger.**
  - `loginctl enable-linger` runs only after explicit consent in the installer (decision 9).
  - Without linger, the engine and every shell stop at logout. `hello.capabilities` reports this, so the dashboard can say so.
- **Root-requiring steps** (installing tmux, Podman): the engine prints the command for the human to run.
- **LATER.** Rootful container engines and privileged Compose features need owner consent to the exact plan hash, and are reported as host-equivalent.

## 12. Reuse

| Source | Item | Use |
|---|---|---|
| fork `streamtype.go:35-56` [V] | `StreamHandler` | Unchanged |
| fork `shell.go:341-412, 538-547, 599-641, 910-946` [V] | `ShellHandler` | Behind the §4.1.3 adapter (synthesised PTY SYN, FIN→reset, no mirrors) |
| fork `share/tmux.go:26-36, 177, 222` [V] | `Runner`, `CheckVersion`, `AttachEnv` | `Runner` and `CheckVersion` copied; `AttachEnv` replaced by an explicit `ForcedEnv` |
| fork `share/worker.go:136-137, 426-439` [V] | Forced attach argv | Pattern, with `-N`, `-u` and `=` exact targets |
| fork `serve_scope.go:38-65` [V] | Handlers built per connection | From a `Lease`; the dispatcher at `:66-77` is not built |
| fork `session.go:140-153, 181-185` [V] | Ready gate; unknown-type reject | Unchanged |
| fork `http.go`, `websocket.go` [V] | Fixed-target proxy, XFF | With the §4.2 deletions |
| fork `connection.go:93-103` [V] | `Authorize` | Replaced by a new hook taking `Verifier.ForConnection` |
| fork `grant`, `links`, `localdns` | — | Not carried |
| Lem `status.py:334-379` [V] | Strict resolver | Principle only; the bind-address check is new |
| Lem `router.py:157` [V] | No fall-through | Made structural (no TCP listener, no in-process handlers) |
| Lem `jobs/db.py:42-67, 69-95` [V] | One active job; orphan handling | `busy`; reconcile-then-fail on restart |
| Lem `security.py:522` [V] | RFC 7807 | P5 error bodies |
| p2claw `local_api.rs:298-349, 364-391, 700-760` [V] | Peer-UID socket, directory check, ack-or-pending | P5, plus the user-namespace check |
| p2claw `routes.rs:546, 584-587` [V] | Atomic 0600 write | With the `fchmod`, `O_NOFOLLOW`, directory fsync and swap-after-rename fixes |
| p2claw `routes.rs:287-342` [V] | Degraded-empty guard | Replaced by `state_id` plus adoption (§8, Appendix A) |
| p2claw `coord_conn.rs:778` [V] | Coordinator overwrites auth | Inverted (§6.3) |

## 13. Required tests (ALPHA)

Each test names the control it protects, and must be shown to fail with that control removed.

Tests marked ⊕ run in the end-to-end harness's engine containers, with a user manager and real tmux. The others are Go tests against a fake `Runner`, or against real tmux on a private socket.

| # | Test | Fails if removed |
|---|---|---|
| T1 | A SYN naming a resource outside the grant, and a SYN naming a non-existent ID, get byte-identical `not_found` resets | Scope check; uniform error |
| T2 | A `terminal` SYN naming `app_…`, and an `http` SYN naming `trm_…`, get `not_found` | Kind check |
| T3 | A validly signed lease for principal B ≠ owner gets `not_found` on stream open, and `operation.result` `not_found` for each of the four operation kinds | Owner check in both `AdmitStream` and `AdmitOp` |
| T4 | ⊕ Create a session and record its shell PID. Restart `lem-engine.service`, reattach: same PID, `running` | No `PartOf` between the units |
| T5 | ⊕ Inject a new boot ID: sessions become `lost`. Separately, restart tmux (new PID): its sessions become `lost` | Positive-evidence rules |
| T6 | Fault-inject `list-panes` failing (ECONNREFUSED, timeout) for three cycles: no session leaves `running`, and `unavailable` is set | Transient ≠ lost |
| T7 | ⊕ Split a pane, run `sleep` in it, exit the initial shell: the split's PID survives and the session stays `running`. Exit the split too: tmux destroys the session, the server PID is unchanged, and the terminal becomes `exited` with no exit code. Separately, `kill-session` run from inside the shell also gives `exited`. Neither is ever `running` or `lost`. | Live-pane rule; initial-pane-only `remain-on-exit`; absent-with-same-PID rule |
| T8 | ⊕ With only `lem-trm_abc…` present, `Stop("trm_ab…")` returns nil and `trm_abc…` keeps running | `=` exact targets |
| T9 | ⊕ Stop `lem-tmux.service`, plant a `~/.tmux.conf` that touches a canary, then `terminal.create`: `unavailable`, no new tmux server process, no canary | `-N` on every command |
| T10 | ⊕ Plant the canary `~/.tmux.conf` **before** starting `lem-tmux.service`, then start it and create a terminal: no canary | `-f` Lem config |
| T11 | `cwd` containing `#(touch canary)` gets `invalid_argument` and no canary; a `cwd` containing `;` (including a trailing `;`) gets `invalid_argument`; a symlink to a directory owned by another UID is refused; a symlink to an allowed directory makes tmux receive the resolved path (assert the `new-session` argv); with `$SHELL=/bin/false` the session still runs the `getpwuid` shell | `cwd` validation; resolved path passed; shell source |
| T12 | Labels of 65 bytes, with control characters, or with `#` get `invalid_argument` | Label validation |
| T13 | ⊕ FIN on an attach stream: `tmux list-clients` drops it within 1 s. Revocation and `terminal.stop` also end the attach *process*. A 9th attachment is refused. | FIN→reset adapter; close paths; attachment cap |
| T14 | Typing a canary in a terminal: the canary is absent from the journal, from `journalctl --user` for both units, and from every control message | Nil mirrors; inventory allowlist |
| T15 | A cwd and argv-derived canary appears in no control message; the label does | Inventory allowlist |
| T16 | `app.create` with `10.0.0.1`, `169.254.169.254`, `0.0.0.0`, `::`, `127.0.0.2`, `::ffff:127.0.0.1`, `::1%lo`, a hostname, port 0 or port 65536 gets `invalid_argument` | `Validate` |
| T17 | Edit `state.json` so that an app's address is `10.0.0.1`. With load-time `Validate` disabled, the dial is still refused. Edit only the port, with in-process re-pointing simulated: refused. | Dial guard: literal set; address and port equality |
| T18 | ⊕ A route created against an engine-UID dev server. Once it stops, a second UID binds the port: streams fail `foreign_listener`, and that listener records zero accepts. `app.create` against a port held by a second UID fails `foreign_listener`, reporting that UID; re-submitting with `listener_uid` set to it succeeds. A dual-stack `[::]:P` listener owned by the engine serves a `127.0.0.1:P` route; the same listener owned by the second UID is refused. With `listener_uid: "none"` pinned, a row appearing later is refused. | Pinned listener UID; row-matching rule, including the dual-stack case |
| T19 | The upstream answers `302 Location: http://127.0.0.1:<other>/` on the first request and on later ones: the browser gets the 302, and `<other>` records zero accepts | `CheckRedirect` change (`http.go:520-540`); probe removal |
| T20 | A request path `/127.0.0.1:<other>/x` reaches the fixed upstream as that literal path | Dynamic mode removed |
| T21 | The upstream receives no `X-Lem-*`, `Forwarded`, `X-Forwarded-Host` or `Authorization` that was not in the browser's request, and none injected by the engine; forged `X-Forwarded-For` is replaced | Header stripping; no credential added |
| T22 | An `http` SYN with no `type`, or no `resource`, gets `not_found`; no in-process handler answers | No `HTTPLocal` or dispatcher |
| T23 | `ss -ltnp` shows no TCP listener owned by the engine, and `ss -lunp` shows no engine socket on port 5353. The engine's own WebRTC/ICE UDP sockets are expected and not checked. | No TCP API; `localdns` (mDNS) removed |
| T24 | Same key and same args: one tmux session. Same key, different args: `idempotency_mismatch`. Same key after `failed`: the same failed operation comes back | Idempotency rules |
| T25 | The permit binds key K and hash H. A request with key K and different args, or a different key, is refused | Engine-computed hash passed to `ForOperation` |
| T26 | Fault-inject a kill after `new-session` and before the final persist. On restart the operation is `succeeded` and there is no second session. Kill before `new-session`: `failed`/`interrupted`, and no session | Write-ahead ordering; reconcile-before-fail |
| T27 | With an injected pause in the first operation, a second operation on the same resource gets `busy`, while an operation on another resource completes | Per-resource serialisation |
| T28 | A corrupt `state.json`, and a missing one with key material present: a new `state_id`, `hello{degraded:"state_lost"}`, and surviving `lem-trm_*` sessions adopted as `recovered` and attachable. Orphans are never killed. | Adoption; `state_id` lineage |
| T29 | A `schema: 2` file with an incompatible `resources` type is byte-identical after start, the engine reports `newer_schema`, and streams get `state_unavailable` | Schema peek before decode; no rename |
| T30 | A pre-existing 0644 `state.json.tmp` ends up 0600. A symlinked `.tmp` is refused. A failed rename leaves in-memory state unchanged. | Atomic-write fixes |
| T31 | Revoke permit P, restart the engine, and present P again (still within `NotAfter`): refused. A `hello_ack` with a lower epoch does not lower `policy_epoch_max`. | Persisted epoch and revocations |
| T32 | ⊕ `policy.revoke{permit_ids:[P]}` during a live attachment closes the stream and the attach process within 2 s; lease expiry does the same | `Lease.Done()` wiring |
| T33 | A 257 KiB message, or a 1,001-resource snapshot, closes with 4002, as does `v:2` | Message caps; version check |
| T34 | `inventory.ack` with extra resource fields changes nothing on disk | One-way inventory |
| T35 | tmux absent, or `systemd --user` absent: `terminal.create` gets `unsupported` with a reason, and no PTY is spawned | No emulation fallback |
| T36 | The engine started as root, or with a state directory owned by another UID, exits non-zero | Privilege and ownership checks |
| T37 | Control-plane contract test, using a scripted engine.<ul><li>Snapshot S1 under `state_id` A holds `trm_X` and `app_Y`.</li><li>Snapshot S2 under `state_id` B holds `trm_X` (`recovered`) and nothing else.</li></ul>Expected: the dashboard shows `trm_X` **once**, as `recovered`, with S2's fields, and shows `app_Y` as `unknown`. Nothing is deleted until the owner dismisses it. An empty snapshot under the same `state_id` removes resources from the view only, and garbage-collects no linked control-plane records. | `state_id` handling; merge of reappearing IDs; no GC on snapshot |
| T38 | Adoption ignores `lem-trm_bad`, `lem-trm_<25 chars>` and `lem-other`, and adopts only well-formed `lem-trm_<ULID>` names | Strict adoption parse |

P5 adds, for the local API:

- a second UID, and a same-UID peer in a different user namespace, are closed with zero bytes;
- a 1 MiB body gets 413;
- the header timeout and the 32-connection cap are enforced;
- a missing `XDG_RUNTIME_DIR` means refusing to start;
- a stale socket is replaced, and a live one is an error.

LATER, with view mode: T-view (typing a canary in view mode creates nothing, with each layer disabled in turn), and T-view-switch (with `ViewOnly` off, prefix `)` does not show another session).

## 14. Alternatives rejected

- **PTYs held by the engine.** Shells would die on every engine restart or upgrade, and Lem would have to rebuild fan-out and scrollback.
- **dtach or abduco.** No read-only attach, and no fork code for them.
- **One tmux server per session.** `-D` cannot create a session [V tmux 3.4], so this means N units. Revisit if tmux crashes are observed.
- **The user's default tmux server, or the engine starting tmux itself.** Either reads the user's config, and the latter lives in the engine's cgroup [V tmux 3.4].
- **Browser-named or dynamic targets, and server-side redirect following.** Each lets the target move (`http.go:520-540`, `:701-745`).
- **Any `127/8` address or hostname as an upstream.** Opens a TOCTOU window and buys nothing.
- **Trusting the control channel instead of a permit per operation.** A routing bug could run tenant A's request on tenant B's machine (brief §5.4).
- **SQLite.** One writer and tens of rows.
- **A universal `Provider` interface.** It invites emulating capabilities a provider lacks.
- **The local socket and CLI as the ALPHA publishing path.** A second authenticated surface for an outcome the dashboard path already gives (§2.4).
- **ALPHA YAGNI cuts:**
  - operation cancellation;
  - generations and `If-Match`;
  - `inventory.delta`;
  - the no-systemd fallback;
  - the WebSocket flag;
  - `policy.revoke` selectors other than permit IDs;
  - view mode.

  Each can be added later without changing an ALPHA signature.

## 15. Open questions for the project owner

None remain. The two raised in revision 2 are closed by the owner:

1. **Read-only view is out of the alpha.** It ships with sharing (§6.4).
2. **`systemd --user` is required for terminals in the alpha.** There is no fallback (T35).

---

## Appendix A. Response to review 1

Every finding was addressed. Where the fix differs from what the reviewer suggested:

- **F-B1 (scope).** Applied: Harbor is gone, the ALPHA is owner-only for streams and operations, sharing is a LATER note, and retention is 30 days.
- **F-B2 (reconciler).** Applied with one difference.
  - The reviewer suggested "lost only when the socket is ENOENT or ECONNREFUSED *while the unit is inactive*". Positive evidence here is instead a changed boot ID, or a **reachable server with a new PID** that lacks the session. This needs no systemd queries, and it treats every connection error as transient.
  - Under that rule a session cannot come back after `lost` (the server that held it is gone), so no `lost → running` edge is needed.
- **F-S10a (degraded guard).** The reviewer kept the guard and added adoption. Adoption is applied. The guard itself is **replaced** by a new `state_id`:
  - with no ALPHA CLI there is no `lem state accept-empty`, and clearing the guard on the first mutation would happen the moment the owner creates a terminal;
  - a lineage ID lets the control plane tell "deleted" from "state lost" permanently, instead of for one snapshot.
- **F-S10c (retry).** Same-key retry returns the failed operation, and a new key re-executes. This follows ordinary idempotency-key semantics; re-executing on the same key would make the key mean two things.
- **F-S12 (port rebinding).** Implemented as an ALPHA control on Linux, not just a stated residual risk. It is about 50 lines, and the alpha targets Linux.
- **F-S6.** Recorded in §6.4 as binding on the future view-mode design. No view mode ships in the ALPHA, so no tmux key changes are made now.

I checked these claims against source or tmux 3.4 myself; all hold:

- tab close does not detach (`shell.go:910-946`);
- server-side redirect re-targeting (`http.go:520-540`);
- p2claw renames a newer-schema file aside (`routes.rs:299-318`, `:470-475`);
- `#()` executes in `-c` (and in `-s`, which the review did not mention);
- prefix kill on an absent exact name.

## Appendix B. Response to review 2

All findings applied. I re-checked both tmux claims on tmux 3.4 with a private socket:

- after the dead initial pane is removed and the last split exits, `has-session` fails while the server PID is unchanged;
- `-c "…;"` followed by `kill-server` killed the server.

Changes by finding:

- **R2-B1:** added the absent-with-same-PID → `exited` rule (§4.1.2), and extended T7.
- **R2-S1:** the listener UID is now pinned at creation, with owner approval for another UID, a `none` pin, the row-matching rule including dual-stack, and the ambiguity rule (§4.2). T18 covers them.
- **R2-S2:** `;` is refused in `cwd`; tmux receives the resolved path; adoption names are parsed strictly (T11, T38).
- **R2-S3:** T23 is scoped to TCP listeners and mDNS.
- **The `state_id` condition:** the control-plane contract and the reappearing-ID merge rule are added to §8, and tested by T37.
- **NITs:**
  - N1: window and pane targets use `=lem-<id>:`.
  - N2: `pane_dead_signal` [A]; not re-verified here.
  - N3: runaway-epoch recovery is re-enrolment (§6.2).
  - N4: T10.
  - N5: §15 closed.
