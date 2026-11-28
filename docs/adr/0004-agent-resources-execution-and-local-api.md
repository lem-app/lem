# ADR-0004: Agent resources, execution providers and local API

- **Status:** Proposed
- **Date:** 2026-11-27
- **Deciders:** project owner
- **Depends on:** ADR-0001 (transport), ADR-0002 (identity, enrollment, permits), ADR-0003 (origins)
- **Settled earlier, not revisited here** ([`docs/reorientation/PLAN.md`](../reorientation/PLAN.md)): the Go agent is forked from a vertical slice of BitBang; a new Go control plane; Harbor is one provider over generic Compose execution; YAGNI (no plugin system, no scheduler).

Evidence markers: **[V `path:line`]** means verified by reading the source at the pinned SHA. **[A]** means assumed and to be checked in the P1 spike. Upstream pins: bitbang-cli `4d1610a`, p2claw-agent `4b62d41`. Lem paths are under `server/app/` at `refactor/platform` `b8801ac`.

Scope tags: **ALPHA** means built for the alpha slice (enrol two machines, open a persistent terminal on each, view one published local port). **LATER** means sketched only, to show that it fits without changing the ALPHA interfaces.

---

## 1. Context

The requirements are R5 (persistent terminals), R6 (publish a port), R11 (safe operations), R13–R15 (execution, workspaces, a programmable lifecycle), §5.3–5.4 of the brief, its §7 and its §8 threat table. What exists today:

- **Lem host (Python).** Lem has no terminals, no process execution, no local socket and no resource CLI [V per `lem-host.md` §3]. Some of its invariants are worth keeping:
  - the strict port resolver, which returns `None` rather than guessing [V `services/status.py:334-379`, `:405-439`];
  - the router, which never falls through to the local API [V `tunnel/router.py:157`];
  - at most one active job per service, enforced by a partial unique index [V `jobs/db.py:42-67`];
  - orphaned jobs are failed on restart [V `jobs/db.py:69-95`];
  - bind posture is read from the real socket [V `security.py:353-400`];
  - errors are RFC 7807 problems [V `security.py:522`].
- **The anti-pattern to remove.** An authorised tunnel peer gets the root API token stamped onto its requests [V `tunnel/http_proxy.py:610-617`].
- **Harbor** is av/harbor, an AI-stack Compose catalog, pinned at v0.3.20. From v0.4.0 its compose files moved to `services/<name>/`, which Lem's scanner cannot read. Lem drives it through `harbor.sh` subprocesses, and installed ports probably bind `0.0.0.0` [V/I per `lem-host.md` §2].
- **BitBang fork (Go).**
  - A per-session handler interface [V `internal/streamtype/streamtype.go:35-56`].
  - Handler sets built per peer from that peer's grant, so ungranted stream types do not exist for the session [V `cmd/bitbang/serve_scope.go:38-80`].
  - No SYN is accepted before the handshake completes [V `internal/session/session.go:140-153`]. Unknown stream types are rejected [V `session.go:181-185`].
  - A PTY shell handler with `ForcedArgv`, `ForcedEnv`, `ViewOnly` and `AcquireSlot` [V `internal/streamtype/shell.go:341-412`]. It refuses client argv when pinned [V `shell.go:599-612`].
  - tmux sharing that runs `attach-session` / `attach-session -r` through that handler [V `internal/share/worker.go:136-137`, `:426-439`]. It requires tmux ≥ 3.2 [V `internal/share/tmux.go:177`] and sanitises the attach environment [V `tmux.go:222`].
  - An HTTP proxy with a fixed-target mode [V `internal/streamtype/http.go:96-103`, `:698-700`]. Even pinned, it can still re-point its target on a same-host probe redirect [V `http.go:144-160`, `:270-282`]. Its dynamic mode re-targets per request [V `http.go:701-745`].
  - An `Authorize` hook where the access code is checked today [V `internal/peer/connection.go:93-103`], and `Access` roles `control`/`view` [V `internal/protocol/swsp.go:62-67`].
  - BitBang has **no persistence**: a shell dies with its stream [V per `bitbang.md` §7].
- **p2claw (patterns only).**
  - A Unix socket checked with `peer_cred` [V `crates/agent/src/local_api.rs:298-349`] and a parent-directory ownership check [V `local_api.rs:364`].
  - A write-then-wait-for-ack-or-pending contract [V `local_api.rs:700-760`].
  - A versioned route file whose downgrade guard makes older binaries refuse it [V `crates/agent/src/routes.rs:64-69`, `:470`].
  - A degraded-empty-table guard [V `routes.rs:287-342`].
  - Atomic 0600 writes [V `routes.rs:546`, `:584-587`].
  - Its defaults are the wrong way round for Lem: routes are public by default, and the coordinator overwrites app auth [V `coord_conn.rs:778`].

## 2. Decision (summary)

1. **One resource model, persisted on the agent.**
   - The agent is the source of truth for what exists on its machine. The control plane holds a cache fed by inventory.
   - Kinds: `machine`, `terminal`, `app`, `operation` (ALPHA); `workspace`, `workload`, `volume`, `installation` (LATER).
2. **Persistent terminals use tmux in the alpha, not PTYs held by the agent** (§5.1).
   - The tmux server runs in its own `systemd --user` unit with a Lem-only socket and config.
   - Attachments reuse the fork's `ShellHandler` with a forced `tmux attach` argv. Read-only attaches add `ViewOnly` and `-r`, the same double enforcement as `bitbang share`.
3. **Apps are host-owned fixed routes.**
   - Each route has exactly one upstream, chosen when the route is created. In the alpha that is a literal loopback `addr:port`; later it can also be a container target resolved strictly.
   - Clients never choose targets. The agent never falls through to itself: it has no TCP listener at all.
   - The fork's dynamic proxy and its probe re-targeting are deleted, not configured off.
4. **Providers are small, separate interfaces per resource kind**, each with explicit `Capabilities()`. An unsupported capability returns `unsupported`; it is never emulated.
5. **Every mutation is an `Operation`.** It carries an idempotency key, the generation it expects, a state machine and cancellation. Operations from the local API and from the control plane share one queue.
6. **The agent authorises streams and operations itself**, from an ADR-0002 `Grant`, and applies two local ceilings the control plane cannot raise:
   - each resource has an **audience**, default `owner`;
   - the machine has a **sharing ceiling**, default `none`, which can be changed only through the local socket.
7. **Inventory flows one way, agent → control plane.** Nothing the control plane sends in an ack or snapshot changes local state; only explicit, authorised operations do.
8. **Local API:** HTTP/1.1 JSON over a Unix socket, authorised by the peer UID. The `lem` CLI is the same binary as the agent and is a thin client of that socket.

## 3. Resource model

### 3.1 Identifiers and common envelope (ALPHA)

IDs are opaque and generated by the agent: `<prefix>_<ULID>`. Prefixes are `mch` (the machine ID itself comes from ADR-0002), `trm`, `app`, `op`; LATER also `wsp`, `wkl`, `vol`, `ins`. Labels are user-chosen display strings (≤ 64 bytes UTF-8, no control characters). A label is never used as a runtime identifier.

```go
package resource

type Kind string

const (
    KindMachine      Kind = "machine"
    KindTerminal     Kind = "terminal"
    KindApp          Kind = "app"
    KindOperation    Kind = "operation"
    KindWorkspace    Kind = "workspace"    // LATER
    KindWorkload     Kind = "workload"     // LATER
    KindVolume       Kind = "volume"       // LATER
    KindInstallation Kind = "installation" // LATER
)

type Ref struct {
    Kind Kind   `json:"kind"`
    ID   string `json:"id"`
}

type Audience string

const (
    AudienceOwner  Audience = "owner"  // only the enrolled owner principal (default)
    AudienceShared Audience = "shared" // principals holding a grant, within the machine ceiling
)

// Meta is common to every persisted resource.
type Meta struct {
    Ref                Ref       `json:"ref"`
    Label              string    `json:"label"`
    WorkspaceID        string    `json:"workspace_id,omitempty"` // LATER; empty = machine-level
    Audience           Audience  `json:"audience"`
    Generation         uint64    `json:"generation"`          // bumped on every spec/desired change
    ObservedGeneration uint64    `json:"observed_generation"` // last generation the provider acted on
    CreatedAt          time.Time `json:"created_at"`
    UpdatedAt          time.Time `json:"updated_at"`
    CreatedBy          string    `json:"created_by"` // "local:uid=1000" or "<iss>|<sub>"; audit display only
}
```

`WorkspaceID` is the only hook a later workspace needs on existing kinds. A terminal or app inside a workspace is still a `terminal` or `app`.

### 3.2 Terminal session (ALPHA)

```go
type TerminalSpec struct {
    Cwd  string `json:"-"` // absolute, existing, owned by agent UID; default $HOME. Never leaves the agent.
    Cols uint16 `json:"cols"`
    Rows uint16 `json:"rows"`
    // No argv and no env in ALPHA. The session runs the user's login shell from
    // getpwuid(3), not $SHELL, as [shell, "-l"]. Arbitrary commands are workloads (LATER).
}

type TerminalState string

const (
    TermStarting TerminalState = "starting"
    TermRunning  TerminalState = "running"
    TermStopping TerminalState = "stopping"
    TermStopped  TerminalState = "stopped" // stopped explicitly
    TermExited   TerminalState = "exited"  // the shell exited; ExitCode is set
    TermLost     TerminalState = "lost"    // tmux server or host went away (reboot, crash)
    TermFailed   TerminalState = "failed"  // creation failed
)

type TerminalStatus struct {
    State          TerminalState `json:"state"`
    ExitCode       *int          `json:"exit_code,omitempty"`
    Attached       int           `json:"attached"` // live attachments, counted by the agent
    LastAttachedAt *time.Time    `json:"last_attached_at,omitempty"`
    Reason         string        `json:"reason,omitempty"` // error code (§7), never free text from tmux
    // Local only, never sent to the control plane: tmux session name, server PID, boot_id.
}
```

### 3.3 App route (ALPHA)

```go
type UpstreamKind string

const (
    UpstreamLoopback  UpstreamKind = "loopback"  // ALPHA
    UpstreamContainer UpstreamKind = "container" // LATER: workload + container port, resolved strictly
)

type Upstream struct {
    Kind UpstreamKind `json:"kind"`
    // loopback: Addr must be exactly 127.0.0.1 or ::1, and Port 1..65535.
    // Hostnames, "localhost", other 127/8 addresses and IPv4-mapped forms are refused.
    Addr netip.Addr `json:"addr,omitempty"`
    Port uint16     `json:"port"`
    // container (LATER):
    WorkloadID    string `json:"workload_id,omitempty"`
    ContainerPort uint16 `json:"container_port,omitempty"`
}

type AppSpec struct {
    Upstream  Upstream `json:"upstream"`
    Scheme    string   `json:"scheme"`    // ALPHA: "http" only. "https" LATER, with explicit verify settings.
    WebSocket bool     `json:"websocket"` // whether app-ws streams are allowed
}

type AppReachability string

const (
    AppUnknown     AppReachability = "unknown"
    AppReachable   AppReachability = "reachable"   // a TCP connect to the exact upstream succeeded
    AppUnreachable AppReachability = "unreachable" // nothing is listening; the route still exists
)

type AppStatus struct {
    Published    bool            `json:"published"` // false while being created, deleted or quarantined
    Reachability AppReachability `json:"reachability"`
    Reason       string          `json:"reason,omitempty"`
}
```

Registering a port that nothing is listening on yet is allowed; a dev server often starts later. The only probe is a single TCP connect to the exact `addr:port`, with a 1 s timeout, when the route is created and then every 30 s while it is published. The agent never scans ports and never discovers them.

### 3.4 Operation (ALPHA)

```go
type OpKind string

const (
    OpTerminalCreate OpKind = "terminal.create"
    OpTerminalStop   OpKind = "terminal.stop"
    OpAppCreate      OpKind = "app.create"
    OpAppUpdate      OpKind = "app.update" // label, websocket, audience (within the ceiling, §6.3)
    OpAppDelete      OpKind = "app.delete"
    // LATER: workspace.{create,start,stop,delete}, workload.{create,start,stop,delete},
    //        volume.delete, installation.{plan,apply,upgrade,rollback,uninstall}
)

type OpState string

const (
    OpQueued     OpState = "queued"
    OpRunning    OpState = "running"
    OpCancelling OpState = "cancelling"
    OpSucceeded  OpState = "succeeded"
    OpFailed     OpState = "failed"
    OpCancelled  OpState = "cancelled"
)

type Operation struct {
    ID           string     `json:"id"`  // "op_…", generated by the agent
    Key          string     `json:"key"` // idempotency key, generated by the requester
    Origin       string     `json:"origin"` // "local" | "control"
    Kind         OpKind     `json:"kind"`
    Target       Ref        `json:"target"` // for *.create, the machine; otherwise the resource
    Result       *Ref       `json:"result,omitempty"` // the resource created
    IfGeneration *uint64    `json:"if_generation,omitempty"`
    RequestHash  [32]byte   `json:"-"` // SHA-256 of the canonical request; detects key reuse
    State        OpState    `json:"state"`
    Phase        string     `json:"phase,omitempty"`    // provider-defined, e.g. "pulling" (LATER)
    Progress     int        `json:"progress,omitempty"` // 0..100 when known
    Error        *Error     `json:"error,omitempty"`
    Cancellable  bool       `json:"cancellable"`
    CreatedAt    time.Time  `json:"created_at"`
    FinishedAt   *time.Time `json:"finished_at,omitempty"`
    // Local journal only, never sent: the full request, Error.Detail, provider stderr (bounded).
}
```

Rules:

- **Idempotency.** `(Origin, Key)` is unique. A retry with the same key and the same `RequestHash` returns the existing operation. The same key with a different hash fails with `idempotency_mismatch`. Finished operations are kept for 7 days or the last 1,000, whichever is larger. Keys must stay unique for at least that long; ULIDs are.
- **One active mutating operation per resource.** This ports `jobs/db.py:42-67`. A second one fails with `busy`, and the response carries the active operation's ID. `*.create` operations are not serialised against each other.
- **Generations.** The agent bumps `Generation` on every accepted spec or desired-state change. `IfGeneration`, when present, must equal the current generation, otherwise the operation fails with `generation_conflict`. Inventory carries both generations, so the dashboard can show "applying".
- **Cancellation.** A queued operation goes straight to `cancelled`. A running one goes to `cancelling`, and its provider context is cancelled. The provider's return value sets the final state, and the resource is then reconciled and reported as it really is. Every ALPHA operation reports `Cancellable=false` once it is running, because each is one sub-second tmux or bookkeeping step. A cancel request then fails with `not_cancellable`; the agent does not pretend.
- **Restart.** When the agent starts, every `queued` or `running` operation is reconciled before new work is accepted. If the provider observes that the resource is already in the requested state, the operation becomes `succeeded`. Otherwise it becomes `failed` with `interrupted`. This improves on Lem's blanket orphan failure (`jobs/db.py:69-95`): a `terminal.create` that finished in tmux but not on disk must not produce a second shell on retry. LATER providers may declare an operation kind resumable, and the agent then re-queues it instead.

### 3.5 LATER kinds (sketch)

| Kind | Key spec fields | States |
|---|---|---|
| `workspace` | runtime `native`/`container`, source (`dir` or git URL), working dir, volume refs, resource profile | `creating → ready → running → stopped → deleting → deleted`, plus `error`, `degraded` |
| `workload` | argv **array** or image digest/Compose project, env refs (host-local secret names, never values), restart policy, limits | `pending → running → exited(code) / failed / stopped` |
| `volume` | host path or named engine volume, owning workspace, retention `retain`/`delete` | `present → deleting → deleted`. Deleting a volume is its own operation with its own action (`volume.delete`); it is never a side effect. |
| `installation` | catalog recipe + revision + digests, approved plan hash, volume refs, app refs | `queued → planning → applying → health-check → ready`, or `failed` / `rollback-required` (brief §7.2). `ready` only after the health check passes. |

## 4. Provider interfaces

Each provider is a concrete Go type that the agent's `main` wires to its kind. There is no registry, no discovery and no loading. Interfaces are per kind; there is no universal `Provider` with ten verbs.

```go
package provider

type Capability string

const (
    // terminal
    CapTermPersistent          Capability = "terminal.persistent"
    CapTermViewOnly            Capability = "terminal.view_only"
    CapTermExitStatus          Capability = "terminal.exit_status"
    CapTermSurvivesAgentRestart Capability = "terminal.survives_agent_restart"
    CapTermSurvivesReboot      Capability = "terminal.survives_reboot" // always false; reported so the UI does not imply it
    // app
    CapAppLoopback  Capability = "app.upstream.loopback"
    CapAppContainer Capability = "app.upstream.container" // LATER
    CapAppWebSocket Capability = "app.websocket"
    // LATER: workload.limits.{cpu,memory,pids}, workload.isolation.container, workload.logs,
    //        workload.exec, volume.quota, compose
)

type Capabilities struct {
    Provider  string              `json:"provider"`  // "tmux", "loopback", …
    Available bool                `json:"available"`
    Reason    string              `json:"reason,omitempty"` // e.g. "tmux >= 3.2 not found"
    Version   string              `json:"version,omitempty"`
    Has       map[Capability]bool `json:"has"` // absent key = false
}
```

### 4.1 TerminalProvider (ALPHA, implementation `tmux`)

```go
type AttachMode string

const (
    AttachControl AttachMode = "control"
    AttachView    AttachMode = "view"
)

// AttachCommand is what the fork's ShellHandler runs as ForcedArgv/ForcedEnv.
// Returning argv, rather than a live PTY, is what lets the fork's handler stay as it is,
// and lets a LATER container provider return "podman exec -it … tmux attach …".
type AttachCommand struct {
    Argv []string
    Env  []string
}

type TerminalProvider interface {
    Capabilities(ctx context.Context) Capabilities
    // Create is idempotent on id: if a session for id already exists, it returns its status.
    Create(ctx context.Context, id string, spec TerminalSpec) (TerminalStatus, error)
    // Observe reports every id in one call (one tmux list-panes). Sessions on Lem's
    // tmux server that match no id are returned in orphans. They are never killed or adopted
    // automatically.
    Observe(ctx context.Context, ids []string) (status map[string]TerminalStatus, orphans []string, err error)
    // Stop is idempotent: an absent session returns nil.
    Stop(ctx context.Context, id string) error
    // Attach returns the forced command for one attachment. It errors with not_found
    // if the session is not running, and with unsupported for AttachView without CapTermViewOnly.
    Attach(ctx context.Context, id string, mode AttachMode) (AttachCommand, error)
}
```

How the tmux implementation works ([A] for tmux flag behaviour, to verify in the spike against the distro floor):

- **Server.**
  - A separate unit, `lem-tmux.service` (`systemd --user`), runs `tmux -D -S %t/lem/tmux.sock -f <lem>/tmux.conf`. `-D` is foreground mode, tmux ≥ 3.2, and it implies `exit-empty off`.
  - The agent unit has `Wants=`/`After=` on it, but **no** `PartOf=`/`BindsTo=`. Restarting or upgrading the agent therefore leaves the tmux server, and the shells it holds, running.
  - Without systemd (some WSL setups, the test harness), the agent starts the server itself with `setsid`. It then reports `survives_agent_restart=false` unless `/proc/<tmux pid>/cgroup` differs from its own cgroup.
- **Isolation.**
  - `-S` points at a Lem-only socket; `-f` gives Lem's own config, so `~/.tmux.conf` is not read.
  - The config sets `status off`, `history-limit 10000`, `remain-on-exit on` (so the agent can read `#{pane_dead_status}`), `update-environment ""`, `set-clipboard off` and `default-terminal tmux-256color`.
  - The attach environment is the fork's `share.AttachEnv` [V `tmux.go:222`].
- **Names.** The tmux session name is `lem-<id>`, generated by the agent, and every target uses exact match (`-t =lem-<id>`), so `trm_ab` can never resolve to `trm_abc`. A label is never passed to tmux.
- **Create.** `new-session -d -s lem-<id> -x <cols> -y <rows> -c <cwd> -- <shell> -l`. The argv is always at least two elements, so tmux execs it directly with no `sh -c` [A].
- **Observe.** One `list-panes -a -F '#{session_name}\t#{pane_dead}\t#{pane_dead_status}\t#{session_attached}'` call.
  - A dead pane becomes `exited(code)`, and the agent then kills that tmux session.
  - A missing server, or a changed `/proc/sys/kernel/random/boot_id`, turns every `running` session into `lost`.
- **Attach.** Control mode runs `tmux -S … attach-session -t =lem-<id>`. View mode adds `-r` (read-only plus ignore-size in tmux ≥ 3.2 [V comment at `shell.go:367-377`]), and the agent also sets `ShellHandler.ViewOnly=true`.

### 4.2 App upstream resolution (ALPHA, implementation `loopback`)

```go
// Target is the only thing the proxy dials. It is produced by Resolve and nowhere else.
type Target struct {
    Addr   netip.AddrPort // always a literal address; never a hostname
    Scheme string         // "http" in ALPHA
}

type UpstreamResolver interface {
    Kind() resource.UpstreamKind
    Capabilities(ctx context.Context) Capabilities
    // Validate is called when a route is created or updated, and when it is loaded from disk.
    Validate(u resource.Upstream) error
    // Resolve is called when each app stream opens. It returns not_resolvable whenever
    // the answer is not exact; it never falls back to a nearby port or the first published port.
    Resolve(ctx context.Context, u resource.Upstream) (Target, error)
}
```

- **The proxy is the fork's `HTTPHandler`/`WSHandler`, built with `Target` set and with these changes:**
  - delete dynamic-target mode (`http.go:701-745`, `parseTargetFromPath`);
  - delete probe re-pointing (`http.go:144-160`) and `allowRebind` (`:270-282`);
  - drop the `Allow` list (a single target makes it redundant);
  - delete the `InsecureSkipVerify` paths for "local" targets (`http.go:299-303`);
  - take the scheme from `AppSpec.Scheme`, not from probing.
- **Redirects** go back to the browser as they are; the agent does not follow them.
- **Dial-time check.** Every dial uses a `net.Dialer` whose `Control` function refuses any remote address other than `Target.Addr`. Changing what is on disk, or a bug in resolution, therefore still cannot reach a different host.
- **Request headers.** Forged identity headers (`X-Lem-*`, `Forwarded`, `X-Forwarded-*`) are stripped. Lem's `filter_request_headers` [V `tunnel/http_proxy.py:212`] and p2claw's checklist (§5 of `p2claw.md`) are the inputs. No credential belonging to the agent or the dashboard is ever added; this is the inverse of `http_proxy.py:610-617`.
- **LATER `container` resolver.** It asks the container provider for the host binding of `(WorkloadID, ContainerPort)` and accepts exactly two answers. The first is a mapping bound to `127.0.0.1`/`::1` whose container port matches exactly, which ports `_parse_host_port(strict=True)` [V `status.py:334-379`]. The second is the container's address on a Lem-owned private network. Anything else, including a `0.0.0.0` binding, is `not_resolvable`.

### 4.3 LATER: workloads, Compose, Harbor (sketch only; adds no methods to §4.1 or §4.2)

```go
type WorkloadProvider interface { // implementations: "native" (systemd-run --user), "container" (podman/docker)
    Capabilities(ctx context.Context) Capabilities
    Plan(ctx context.Context, spec WorkloadSpec) (Plan, error) // shows mounts, ports, privileges, and the limits it cannot enforce
    Apply(ctx context.Context, id string, plan Plan) (WorkloadStatus, error) // idempotent on id; refuses an unapproved plan hash
    Stop(ctx context.Context, id string) error
    Observe(ctx context.Context, ids []string) (map[string]WorkloadStatus, []string, error)
    Logs(ctx context.Context, id string, tailBytes int) (io.ReadCloser, error) // bounded; stays on the machine
    Delete(ctx context.Context, id string, retainVolumes bool) error
    TerminalProvider() TerminalProvider // a shell inside the workload; reuses §4.1 unchanged
    UpstreamResolver() UpstreamResolver  // the "container" kind for §4.2
}
```

- **Native workloads.** Each runs as `systemd-run --user --unit=lem-wkl-<id>`. That gives supervision independent of the agent, cgroup limits only where the user manager is delegated them (reported per capability), and journald logs.
- **Container workloads.** `compose -p lem-<id>` with project files rendered by Lem. Ports are rewritten to bind `127.0.0.1`, and the Docker socket is never mounted.
- **Harbor** is a catalog adapter. It turns a pinned Harbor revision's service definition into a Compose `Plan` and hands it to the container provider. It does not run `harbor.sh up`.
  - It must read the v0.4+ `services/<name>/` layout.
  - It keeps Lem's exact-image removal [V `services/lifecycle.py:416-482`] and longest-match container mapping.
  - Plans that need host networking, device mounts, privileged mode or the engine socket carry `requires_consent`, and `Apply` refuses them unless the owner approved that exact plan hash.

## 5. Terminal and app lifecycles

### 5.1 Why tmux rather than PTYs held by the agent (ALPHA decision)

| Concern | tmux in its own unit | PTY held by the agent |
|---|---|---|
| Agent restart or upgrade | Shells survive; they live in `lem-tmux.service`, outside the agent's cgroup | Every shell dies; signed self-update would kill the user's work |
| Host reboot | Lost. Reported as `lost`, never as running (brief §7.1) | Same |
| Read-only observers | `attach -r` plus transport `ViewOnly`: two independent layers, already the fork's `share` design | Lem would have to write a fan-out, a single writer and resize arbitration |
| Scrollback | tmux `history-limit` and copy-mode; reattaching repaints the screen | Lem would have to write and bound a ring buffer |
| Reuse of fork code | `ShellHandler` unchanged, plus `share.Runner`/`CheckVersion`/`AttachEnv` | `ShellHandler` would need a persistence layer it was never built for |
| Cost | Runtime dependency on tmux ≥ 3.2. Without it, terminals are unavailable (`unsupported`, with a reason); there is no fallback to ephemeral PTYs | No dependency |

What tmux does not give, stated honestly: no byte-offset replay on reconnect (the browser gets a repaint, and older output is in tmux copy-mode), and no survival across reboot. One tmux server holds every Lem session, so a tmux crash loses all of them. All three are reported to the user, not hidden.

### 5.2 Terminal state machine (ALPHA)

```mermaid
stateDiagram-v2
    [*] --> starting: terminal.create
    starting --> running: tmux session present
    starting --> failed: new-session error
    running --> stopping: terminal.stop
    stopping --> stopped: session gone
    running --> exited: pane_dead (exit code recorded)
    running --> lost: tmux server gone or boot_id changed
    stopped --> [*]
    exited --> [*]
    lost --> [*]
    failed --> [*]
```

Attachments are not states. Closing a browser tab detaches (the stream sends FIN, and the fork's handler sends SIGHUP to the `tmux attach` client, not to the shell). Stopping a terminal closes all of its attachments.

### 5.3 App route state machine (ALPHA)

```mermaid
stateDiagram-v2
    [*] --> creating: app.create (validated)
    creating --> published: persisted
    published --> published: probe reachable/unreachable
    published --> deleting: app.delete
    deleting --> [*]: streams closed, row removed
    published --> quarantined: fails Validate on load (e.g. unknown upstream kind)
    quarantined --> deleting: app.delete
```

### 5.4 Operation state machine (ALPHA)

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running
    queued --> cancelled: cancel
    running --> succeeded
    running --> failed
    running --> cancelling: cancel (only if cancellable)
    cancelling --> cancelled
    cancelling --> succeeded: finished before it observed the cancel
    cancelling --> failed
    running --> succeeded: on restart, reconcile shows target state reached
    running --> failed: on restart, interrupted
```

## 6. Authorisation inside the agent

### 6.1 What the router needs from ADR-0002

ADR-0002 owns the permit format, its signatures, replay protection and channel binding. The agent's router depends only on this:

```go
package authz

type Principal struct{ Issuer, Subject, Tenant string }

type Action string

const (
    ActTerminalCreate Action = "terminal.create" // on machine
    ActTerminalStop   Action = "terminal.stop"
    ActTerminalAttach Action = "terminal.attach" // control: input + view
    ActTerminalView   Action = "terminal.view"   // output only
    ActAppCreate      Action = "app.create"      // on machine
    ActAppUpdate      Action = "app.update"
    ActAppDelete      Action = "app.delete"
    ActAppOpen        Action = "app.open"        // app-http and app-ws streams
    // LATER: workspace.*, workload.*, volume.delete, installation.*, install.privileged
)

type Scope struct {
    Resource resource.Ref
    Actions  []Action
}

// Grant is a permit that ADR-0002 has already verified (signature, aud = this machine,
// time window, jti, channel or operation binding). The router never parses permits.
type Grant struct {
    PermitID    string
    Principal   Principal
    Machine     string
    Scopes      []Scope   // the router accepts a set; ADR-0002 may limit it to one
    NotAfter    time.Time // lease end
    PolicyEpoch uint64
}

// Lease is held for each peer connection.
type Lease interface {
    Grant() (Grant, bool)    // ok=false once revoked or expired
    Done() <-chan struct{}   // closed on revocation or expiry; the router then resets every stream
}

// ADR-0002 must provide both of these.
type Verifier interface {
    // ForConnection runs where the fork's peer.Connection.Authorize hook runs today
    // (internal/peer/connection.go:93-103).
    ForConnection(evidence []byte, binding ConnBinding) (Lease, error)
    // ForOperation verifies the permit attached to an operation.request. It must bind
    // the operation's key and RequestHash, so a captured permit cannot authorise a different operation.
    ForOperation(evidence []byte, opKey string, reqHash [32]byte) (Grant, error)
    Owner() Principal // the owner pinned at enrollment
}
```

### 6.2 Stream admission (ALPHA)

The stream SYN gains one required field. Purposes and fields:

- `terminal` — `{type:"terminal", resource:"trm_…", mode:"control"|"view", cols, rows}`. There is no argv, cwd or env.
- `http` — `{type:"http", resource:"app_…", method, pathname, headers…}`.
- `websocket` — `{type:"websocket", resource:"app_…", pathname}`.

The `file`, `tcp` and dynamic `http` types are not built.

Like `buildHandlers` [V `serve_scope.go:38-80`], the agent builds a handler set for each connection from its `Lease`. Each Lem handler wraps the fork's handlers and runs `Admit` on every SYN before passing it on:

```go
func (r *Router) Admit(l authz.Lease, typ string, res resource.Ref, mode AttachMode) (Binding, error)
```

`Admit` runs these checks in order:

1. The lease is live.
2. `res` is in `Grant.Scopes`.
3. The purpose's action is in that scope. `terminal`+`control` needs `terminal.attach`; `terminal`+`view` needs `terminal.view` or `terminal.attach`; `http`/`websocket` need `app.open`.
4. The resource exists, is active, and its kind matches the purpose.
5. The local ceiling allows it (§6.3).
6. The provider can attach or resolve it.

Any failure in steps 1–4 resets the stream with `not_found`. An unknown resource and an unauthorised one are indistinguishable. Failures in steps 5–6 return their specific code, because by then the caller has shown it is entitled to know the resource exists.

When `Lease.Done()` fires, or the resource stops or is deleted, the router resets the affected streams. The pattern is the fork's `pollPeers` [V `serve_peer.go:157`], driven by events instead of a timer.

### 6.3 Local ceilings the control plane cannot raise (ALPHA)

- **Owner by default.** Every resource is created with `Audience=owner`. Only a grant whose `Principal == Verifier.Owner()` passes step 5 for an owner resource. This holds even if the control plane signs a valid permit for someone else.
- **Machine sharing ceiling.** The agent has `sharing: {terminal: none|view|control, app: none|open}`, default `none`/`none`.
  - It is stored in agent state and can be changed **only through the local socket** (`lem sharing set …`). An operation from the control plane cannot change it.
  - A `shared` resource admits a non-owner grant only for actions within the ceiling.
  - This is what lets the P3 gate ("a read-only share cannot type") hold under a buggy control plane. If the ceiling is `view`, `terminal.attach` from a non-owner is refused no matter what the permit says.
- **Per-resource audience changes** are explicit `app.update`/`terminal.update` operations. `terminal.update` carries only audience and arrives with the P3 read-only-share gate, without changing §4.1. Each is recorded in the local journal and shown in `lem … list`. A remote operation may set `shared` only if the ceiling is above `none`. Narrowing is always accepted from either side.
- **The inventory direction is one way.** `inventory.ack` carries a sequence number and nothing else. Neither acks nor snapshots can change a local field. This is the inverse of p2claw's auth overwrite at `coord_conn.rs:778`.
- **The limit of this protection.** A fully compromised control plane can sign an owner-principal permit for a browser key it controls. The ceilings defend against control-plane bugs and policy errors, such as cross-tenant mix-ups or broken sharing logic. They do not defend against compromise of the signing key. ADR-0002 owns that residual trust.

## 7. Error taxonomy (ALPHA)

```go
type Code string

const (
    ErrNotFound            Code = "not_found"            // also returned when unauthorised (§6.2)
    ErrPermissionDenied    Code = "permission_denied"    // authorised for the resource but not this action, or the ceiling refuses
    ErrInvalidArgument     Code = "invalid_argument"
    ErrUnsupported         Code = "unsupported"          // the capability is absent; it is never emulated
    ErrUnavailable         Code = "unavailable"          // provider down (tmux server gone); retryable
    ErrNotResolvable       Code = "not_resolvable"       // the strict resolver refused to guess
    ErrBusy                Code = "busy"                 // another mutating operation is active on the resource
    ErrGenerationConflict  Code = "generation_conflict"
    ErrIdempotencyMismatch Code = "idempotency_mismatch"
    ErrNotCancellable      Code = "not_cancellable"
    ErrInterrupted         Code = "interrupted"          // the agent restarted mid-operation
    ErrConsentRequired     Code = "local_consent_required" // a ceiling change was attempted remotely
    ErrStateUnavailable    Code = "state_unavailable"    // degraded or newer-schema state (§8)
    ErrTooLarge            Code = "too_large"
    ErrInternal            Code = "internal"
)

type Error struct {
    Code      Code   `json:"code"`
    Message   string `json:"message"` // fixed, agent-authored text; safe to send to the control plane
    Retryable bool   `json:"retryable"`
    Detail    string `json:"-"`       // provider stderr and similar; local journal and local API only
}
```

## 8. Agent-local durable state (ALPHA)

- **Location.** `$XDG_STATE_HOME/lem/` (default `~/.local/state/lem/`), with the directory at 0700. The agent refuses to start if the directory is owned by another UID. It never reads or writes the Python server's `~/.lem/`. Key material (ADR-0002) lives in the same directory under the same write discipline.
- **File.** A single `state.json`, holding `{schema: 1, inventory_seq, last_boot_id, sharing, resources[], operations[]}`. JSON was chosen over SQLite because there is one writer, the table holds tens of rows, and the file is human-inspectable.
- **Atomic write.**
  1. Open `state.json.tmp` with `O_CREAT|O_TRUNC|O_WRONLY` and mode 0600, then `fchmod 0600` in case the file already existed. This fixes p2claw's create-only mode.
  2. Write, `fsync`, `rename`, then `fsync` the directory (p2claw omits the directory fsync).
  3. Swap the in-memory snapshot only **after** the rename succeeds (p2claw swaps first).
  4. Persist on every state *transition*. Progress ticks are not persisted.
- **Schema guard.**
  - A file whose `schema` is newer than the binary knows is never rewritten. The agent then runs **degraded**: the control connection stays up and reports `degraded: "newer_schema"`; every stream open and mutation fails with `state_unavailable`; reads return 503.
  - A row the binary cannot validate, such as an unknown upstream kind or a non-loopback address, is **quarantined**: kept on disk, not served, and reported locally. It is never silently dropped.
- **Corrupt or missing file.**
  - A corrupt file is renamed to `state.json.corrupt.<ts>`, and the agent starts degraded with `degraded: "state_lost"`.
  - A missing file when `state.initialized` exists means the same thing.
  - Either way, the agent **will not send an `inventory.snapshot`** until a local mutation, or `lem state accept-empty`, confirms that the empty table is real. This ports p2claw's guard [V `routes.rs:287-342`]. Without it, the control plane would garbage-collect share grants for resources that still exist in tmux.
- **Reconciler.** It runs at start, on every boot-id change, after every operation, and every 30 s. For each kind it calls `Observe` once and updates the observed status. If anything changed, it bumps `inventory_seq` and sends a delta. It never restarts a terminal. It only reports orphans: `lem-*` tmux sessions with no row.

What survives an agent restart: resources, operations, `inventory_seq`, the ceilings, and the shells themselves, because tmux runs outside the agent. What does not survive: peer connections, attachments and leases. Browsers reconnect and present permits again.

## 9. Control messages (agent ⇄ control plane)

The transport and authentication are ADR-0002's (`WSS /v1/agent/control`, machine credential). The envelope is `{"v":1, "type":"…", "id":"<ulid>", …}`. Messages are capped at 256 KiB and an inventory at 1,000 resources. Unknown `type` values are logged and ignored; unknown fields are ignored. A different `v` closes the connection with 4002. Close codes are 4001 unknown machine, 4002 protocol, 4009 superseded by a newer instance, and 4010 revoked (taxonomy from p2claw `control-proto`).

| Type | Direction | Fields (exhaustive for ALPHA) |
|---|---|---|
| `hello` | A→C | `agent_version`, `proto:[1]`, `machine_id`, `boot_id_changed:bool`, `inventory_seq`, `degraded?:"state_lost"\|"newer_schema"`, `capabilities:{terminal,app}` (§4) |
| `hello_ack` | C→A | `server_time`, `policy_epoch` |
| `heartbeat` | both | `ts` |
| `inventory.snapshot` | A→C | `seq`, `resources:[InventoryItem]`. Replaces the control plane's *view*, and is never a delete instruction. Suppressed while degraded. |
| `inventory.delta` | A→C | `seq`, `base_seq`, `upserts:[InventoryItem]`, `removed:[Ref]` |
| `inventory.ack` | C→A | `seq`, `resync:bool`. Carries no resource fields. |
| `operation.request` | C→A | `key`, `kind`, `target:Ref`, `args` (kind-specific, the same schema as the local API body), `if_generation?`, `permit` (opaque, given to `Verifier.ForOperation`) |
| `operation.accepted` | A→C | `key`, `op_id` (or `operation.result` straight away on validation failure) |
| `operation.progress` | A→C | `op_id`, `state`, `phase?`, `progress?` |
| `operation.result` | A→C | `op_id`, `key`, `state`, `result?:Ref`, `error?:{code,message,retryable}` |
| `operation.cancel` | C→A | `op_id` plus `permit` (with the same action as the original) |
| `policy.revoke` | C→A | `epoch`, and one of `permit_ids[]`, `principal`, or `resource:Ref`. The agent closes the matching leases. |
| `disconnect` | both | `code`, `reason` |

Signalling (`connection.offer/answer/ice`) is ADR-0001/0002 and is not listed here.

`InventoryItem` is an **allowlist**. Nothing else ever leaves the agent:

- common: `ref`, `label`, `workspace_id?`, `audience`, `generation`, `observed_generation`, `created_at`, `updated_at`;
- terminal: `state`, `exit_code?`, `attached`, `last_attached_at?`;
- app: `upstream:{kind, port}` (no address beyond the kind), `scheme`, `websocket`, `published`, `reachability`.

**These never leave the agent:** cwd, argv, environment, tmux names, PIDs, terminal bytes, HTTP bodies or headers, URLs or paths requested, provider stderr, `Error.Detail`, and file paths.

Logging:

- **Local journal** (`$XDG_STATE_HOME/lem/journal.log`, 0600, rotated at 10 MiB × 3): every operation with its full request, local caller UID or principal, admission decisions (resource, action, outcome, permit ID) and error detail. Terminal content is never logged.
- **Control plane:** operation and inventory metadata as above. The agent emits no stream-level telemetry beyond what ADR-0001 needs for path display.

## 10. Local API and `lem` CLI (ALPHA)

### 10.1 Socket and authorisation

- **Socket.** `$XDG_RUNTIME_DIR/lem/agent.sock`. The parent directory is created 0700. The agent refuses to start if the directory is owned by another UID (p2claw `local_api.rs:364`) and sets the socket to 0600.
  - A stale socket is removed only after a failed connect probe. A live one is a hard error ("another agent is running").
  - Without `XDG_RUNTIME_DIR`, the agent refuses to start; it does not fall back to `/tmp`.
- **Peer check.** Every accepted connection is checked with `SO_PEERCRED`, and a UID other than the agent's is closed before any byte is read. Root is not exempt.
- **Trust boundary.** Same UID means owner authority. This is stated, not hidden: any process running as the user, including a coding agent, can create terminals and publish ports. Narrower local clients are LATER (§13).
- **Limits.** Request bodies are capped at 64 KiB (`413 too_large`). The header read timeout is 5 s, and there are at most 32 concurrent connections.
- **No TCP listener.** The agent never opens one. That makes "no fall-through to the agent's own API" structural: no app upstream can point at the agent.

### 10.2 Routes

JSON in and out. Errors are `application/problem+json` (RFC 7807, as in Lem `security.py:522`) with a `code` member from §7. Mutating routes accept `Idempotency-Key`. The CLI always sends one and reuses it when it retries.

| Method and path | Body / result | Status |
|---|---|---|
| `GET /v1/status` | machine ID, agent version, control link state, `degraded?`, sharing ceiling | 200 |
| `GET /v1/capabilities` | §4 `Capabilities` per provider | 200 |
| `GET /v1/terminals` | list with full local detail, including cwd | 200 |
| `POST /v1/terminals` | `{label, cwd?, cols?, rows?}` → `{operation, resource, sync}` | 201 when finished within 2 s, else 202 + `Location` |
| `GET /v1/terminals/{id}` | resource | 200 / 404 |
| `DELETE /v1/terminals/{id}` | → `{operation}` (stop) | 202 / 200 |
| `GET /v1/apps` | list | 200 |
| `POST /v1/apps` | `{label, port, addr?:"127.0.0.1"\|"::1", websocket?:true}` → `{operation, resource, sync}` | 201 / 202 |
| `PATCH /v1/apps/{id}` | `{label?, websocket?, audience?}`, with optional `If-Match: <generation>` | 200 / 409 |
| `DELETE /v1/apps/{id}` | → `{operation}` | 200 / 202 |
| `GET /v1/operations/{id}` | operation, including local `detail` | 200 / 404 |
| `POST /v1/operations/{id}/cancel` | operation | 200 / 409 `not_cancellable` |
| `GET /v1/sharing` · `PUT /v1/sharing` | `{terminal, app}` ceiling. This is the **only** way to change it. | 200 |

`sync` is `"acked"` when the control plane acknowledged the resulting inventory sequence within 2 s. It is `"pending"` when it did not, or when the agent is offline; the local write is durable either way and is announced on reconnect. This is p2claw's write-then-wait-for-ack-or-pending contract [V `local_api.rs:700-760`], except that the control plane cannot reject or roll back a local write.

HTTP status mapping: `not_found` 404, `permission_denied` 403, `invalid_argument` 400, `unsupported` 501, `unavailable` 503, `state_unavailable` 503, `busy`/`generation_conflict`/`idempotency_mismatch`/`not_cancellable` 409, `local_consent_required` 403, `too_large` 413, `internal` 500.

### 10.3 CLI

`lem` is one binary. `lem agent run` is the daemon (what the systemd unit runs); every other subcommand is a client of the socket. All of them take `--json`.

```text
lem status
lem terminal new [--label L] [--cwd DIR]      # prints id; attach from the dashboard
lem terminal list | stop ID
lem app expose --port 5173 [--label L] [--addr 127.0.0.1|::1] [--no-websocket]
lem app list | unexpose ID
lem op show ID | cancel ID
lem sharing show | set --terminal none|view|control --app none|open
lem state accept-empty                         # clears the degraded-empty guard (§8)
```

## 11. Privilege model

- **Default.** The agent and `lem-tmux.service` run as the user under `systemd --user`. The agent never runs `sudo`, has no setuid helper, and never runs as root; at start it refuses if `euid == 0`. Shells and (LATER) workloads run as that user.
- **Things that need more than the user's own rights, and how consent works:**
  - **Persistence after logout.** This needs `loginctl enable-linger $USER`, which may need polkit or admin rights. The installer explains this and runs it only if the user agrees. Without linger, the agent and its sessions stop at logout, and `lem status` says so.
  - **Container engine (LATER).** Rootless Podman or Docker is preferred. A rootful Docker socket is root-equivalent: the provider reports `isolation: "host-equivalent-engine"`, and the owner must enable it locally (`lem provider enable container --accept-rootful`). The engine socket is never mounted into a workload.
  - **Privileged recipes (LATER).** Host networking, devices, privileged mode or socket mounts need `install.privileged` in the permit, a plan hash the owner approved, **and** a local ceiling `privileged_installs: allow`, which can only be set through the socket.
  - **Anything that needs root**, such as installing tmux or Podman: the agent prints the command for the human to run. It does not escalate.

## 12. What is reused, and from where

| Source | Item | Use in Lem |
|---|---|---|
| fork `internal/streamtype/streamtype.go:35-56` [V] | `StreamHandler`, `Stream` | Unchanged; Lem's terminal and app handlers implement it |
| fork `internal/streamtype/shell.go:341-412, 599-612` [V] | `ShellHandler` with `ForcedArgv`, `ForcedEnv`, `ViewOnly`, `AcquireSlot` | Unchanged; one instance per attachment, built from `TerminalProvider.Attach` |
| fork `internal/share/tmux.go:26-36, 177, 222` [V] | `Runner`, `CheckVersion` (≥ 3.2), `AttachEnv` | Copied into the tmux provider. Share's URL, code and ephemeral-identity machinery is dropped. |
| fork `internal/share/worker.go:136-137, 426-439` [V] | Forced attach argv for control and view, `ViewOnly` for view | Same pattern, with `=`-exact targets and Lem's socket |
| fork `cmd/bitbang/serve_scope.go:38-80` [V] | Handler set built per connection from its grant | Same idea; the input is a `Lease`, not `grant.Spec` |
| fork `internal/session/session.go:140-153, 181-185` [V] | No SYN before ready; unknown types rejected | Unchanged; the `Admit` check is added after them |
| fork `internal/streamtype/http.go`, `websocket.go` [V] | Fixed-target proxy, XFF handling | Kept with deletions (§4.2): dynamic mode, probe rebind, `allowRebind`, `Allow`, insecure local TLS |
| fork `internal/peer/connection.go:93-103` [V] | `Authorize` hook | Where `Verifier.ForConnection` runs (ADR-0002) |
| fork `internal/grant`, `internal/links` [V] | String capability grammar, links table | **Not carried.** Replaced by `authz.Grant` and resource IDs. |
| Lem `services/status.py:334-379, 405-439` [V] | Strict resolver | The principle for `UpstreamResolver` and the LATER container resolver |
| Lem `tunnel/router.py:157` [V] | No fall-through | Structural: the agent has no TCP API |
| Lem `jobs/db.py:42-67, 69-95` [V] | One active job per resource; orphan recovery | `busy` rule; restart reconciliation (improved, §3.4) |
| Lem `security.py:353-400, 522` [V] | Bind posture from the real socket; RFC 7807 | Socket ownership checks; error body format |
| Lem `services/lifecycle.py:416-482` [V] | Exact-image removal, data kept by default | LATER Harbor/Compose `Delete(retainVolumes=true)` by default |
| p2claw `local_api.rs:298-349, 364, 700-760` [V] | Peer-UID socket, directory check, ack-or-pending | §10, reimplemented in Go |
| p2claw `routes.rs:64-69, 287-342, 546, 584-587` [V] | Schema downgrade guard, degraded-empty guard, atomic 0600 write | §8, with the directory fsync, swap-after-write and `fchmod` fixes |
| p2claw `coord_conn.rs:778` [V] | Coordinator overwrites the auth gate | **Inverted**: inventory is one way, and ceilings are local (§6.3) |

## 13. Required tests

Each test names the control it protects. Each must be shown to fail with that control removed (PLAN: "plant the attack, watch the gate fail").

| # | Test | Fails if removed |
|---|---|---|
| T1 | A stream SYN naming a resource outside the grant gets `not_found`, and so does a non-existent ID; the two resets are byte-identical | `Admit` step 2, or the uniform error |
| T2 | A `terminal` stream naming an `app_…` ID, and an `http` stream naming a `trm_…` ID, both get `not_found` | Kind/purpose check (step 4) |
| T3 | A view attachment types `touch /tmp/canary\r`, and the canary does not appear. Run once with `ViewOnly` off (tmux `-r` must still block it) and once with `-r` removed (`ViewOnly` must still block it). | Each read-only layer independently |
| T4 | Create a session, run `sleep 9999 & echo $! > pidfile`, restart the agent unit (`systemctl --user restart lem-agent` in the container), reattach: same PID, state `running` | tmux server outside the agent cgroup (no `PartOf`) |
| T5 | Inject a new `boot_id` and kill the tmux server: sessions report `lost`, never `running` | Boot-id and server-gone detection |
| T6 | `app.create` with `10.0.0.1`, `169.254.169.254`, `localhost`, `127.0.0.2`, `::ffff:127.0.0.1` and a hostname all fail with `invalid_argument` | Loopback-literal `Validate` |
| T7 | Edit `state.json` so an app's addr is `10.0.0.1` and restart: the row is quarantined and not served. With `Validate` on load bypassed, the dialer `Control` still refuses the dial. | Load-time validation; dial-time check |
| T8 | The upstream answers `302 Location: http://127.0.0.1:<other>/`, and the agent makes no connection to `<other>` (a listener there records zero accepts) | Probe-rebind / `allowRebind` removal |
| T9 | An app stream request for `/127.0.0.1:<other>/x` reaches the fixed upstream with that literal path | Dynamic-target removal |
| T10 | Two `POST /v1/terminals` with the same `Idempotency-Key` create one `lem-*` tmux session; the same key with a different body gets `idempotency_mismatch` | Idempotency table and request hash |
| T11 | Fault injection kills the agent after tmux `new-session` and before persisting. On restart the operation is `succeeded`, and a retry with the same key creates no second session. | Reconcile-before-fail on restart |
| T12 | Concurrent `app.update` and `app.delete` on one app: one runs, the other gets `busy` | One-active-op rule |
| T13 | Corrupt `state.json`: a fake control plane receives `hello{degraded:"state_lost"}` and **no** `inventory.snapshot` | Degraded-empty guard |
| T14 | A `state.json` with `schema: 2`, read by a schema-1 binary, is byte-identical afterwards, and streams get `state_unavailable` | Newer-schema refusal |
| T15 | A permit for principal B against an owner-audience app gets `not_found`, even though it is validly signed | Owner audience (step 5) |
| T16 | With the ceiling `terminal: view`, a non-owner `terminal.attach` grant on a `shared` terminal is refused; a remote `operation.request` trying to change the ceiling gets `local_consent_required`; an `inventory.ack` carrying extra `audience` fields changes nothing on disk | Local ceilings; one-way inventory |
| T17 | A client running as a second UID in the container is closed with zero response bytes; a socket directory owned by another UID makes the agent refuse to start | `SO_PEERCRED` check; directory ownership check |
| T18 | A 1 MiB request body gets 413 | Body cap |
| T19 | Typing a canary string in a terminal, and creating a session whose cwd and label contain canary values: every message captured at the fake control plane contains no canary except the label | Inventory allowlist |
| T20 | `policy.revoke{permit_ids:[p]}` during a live attachment closes the stream within 2 s; lease expiry does the same | Lease `Done()` wiring |
| T21 | With sessions `trm_ab…` and `trm_abc…` present, stopping the first leaves the second running | `=`-exact tmux targets |
| T22 | A `~/.tmux.conf` that runs `touch /tmp/canary` from a hook does not run | `-f` Lem config |
| T23 | `ss -ltnp` shows no TCP listener owned by the agent PID | No TCP API |
| T24 | With tmux absent, `POST /v1/terminals` gets `unsupported` with a reason, and no PTY process is spawned | No emulation fallback |
| T25 | The agent started as root exits non-zero | Root refusal |

T3, T4, T5, T11, T21 and T22 run in the end-to-end harness's agent containers, with systemd --user inside them. The rest are Go unit or integration tests against a fake tmux `Runner` or a real one in the container.

## 14. Alternatives rejected

- **PTYs held by the agent** (§5.1): shells would die on every agent restart or self-update, and Lem would rebuild tmux's fan-out and scrollback.
- **dtach or abduco:** they have no read-only attach, are less widely packaged, and the fork has no code for them.
- **One tmux server per session:** better crash isolation, but N units or scopes to supervise, and `-D` cannot create a session [A]. Revisit if tmux crashes show up in practice.
- **The user's default tmux server:** it loads the user's config and hooks, mixes Lem's sessions with the user's own, and leaves Lem no exclusive control over names.
- **Dynamic or browser-named proxy targets** (BitBang default, `http.go:701-745`): a client-chosen target, and an allowlist bypass the P0 report found.
- **Allowing any `127/8` address or hostnames as upstreams:** DNS TOCTOU (p2claw `forwarder.rs:521`) for no benefit.
- **Control-plane-authoritative inventory or auth** (p2claw): it lets the control plane silently widen access.
- **Trusting the authenticated control channel instead of a permit per operation:** a control-plane routing bug would then run tenant A's request on tenant B's machine. The brief asks that actor and machine be validated on every message (§5.4).
- **SQLite for agent state:** one writer and tens of rows do not justify it. Revisit if Harbor operations or logs need query-shaped storage. Logs never go in the state file either way.
- **A universal `Provider` interface with every lifecycle verb:** most verbs mean nothing for most kinds, and it invites emulating what a provider cannot do.
- **Scoped local tokens in the alpha:** pointless while the token file is readable by the same UID. Real separation needs a different UID or a container (§15).

## 15. Open questions for the project owner

1. **Turning sharing on.** Is a one-time local `lem sharing set` acceptable for turning sharing on, or should ADR-0002 provide an owner-signed intent (for example, passkey-backed), so the ceiling can be raised from the browser without letting the control plane forge it?
2. **tmux key handling in browser sessions.** Keep the default `C-b` prefix (copy-mode scrollback available), or set `prefix None` and rely on xterm's own scrollback (repaint only)?
3. **Linger.** Should the installer run `loginctl enable-linger` itself after consent, or only print it?
4. **Coding agents.** Is same-UID equals owner acceptable until container workspaces exist? The alternative is a second socket for a separate UID with a fixed scope, such as `app.create` only.
5. **Harbor's future.** Should Harbor stay a catalog at all, given that it is AI-only and its layout changed at v0.4? If so, which version line does the provider target first?
6. **Retention.** 7 days / 1,000 operations for the journal; and should `exited`/`lost` terminals be pruned automatically, and after how long?
7. **Permit scope** (shared with ADR-0002): one resource per permit (one peer connection per pane) or a small set per connection? The router supports both. Choosing one decides how many ICE sessions a split-pane layout costs.
