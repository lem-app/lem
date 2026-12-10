# Lem reorientation plan

**Status:** active — public alpha; 0.1.10 released 2026-12-10 (see [Status](#status-2026-12-10-0110)) · **Started:** 2026-11-27 · **Trunk:** `main` (until 2026-11-28 `refactor/platform`; pre-reorientation state tagged `pre-reorientation`)

Lem is being rebuilt into an identity-centric, multi-machine, browser-native platform:
install Lem Engine on each machine, sign in from any browser, and reach terminals, apps and
workspaces over WebRTC (direct first, TURN fallback). The product requirements are the
research brief `lem-refactoring-research-v2.md` (R1–R15); this file records what was
decided after checking that brief against the code.

## Glossary

- **Lem Engine**, "the engine" in prose: the software Lem runs on each of the user's machines
  (the `lem` binary; `cmd/lem`, `internal/engine`). "Engine" as a short label in the dashboard.
- **Control plane**: the server the browser signs in to (`lem-control`). Its core (sign-in,
  sessions, tenants, enrollment, `internal/cp`) is also called "the control core".
- **Dashboard**: the control plane's web app (`web/dashboard`).
- **Workspace**: the dashboard's tabbed view of open terminals and apps ("workspaces" in prose).
- **Machine**: a computer enrolled in an account, running the engine.
- **Your own apps**, **shared apps**, **publications** (2026-12-04, ADR-0010 and ADR-0011): apps
  only you open; apps named Lem users open inside `app.lem.gg`; apps people without a Lem account
  open at `<name>.lemhosted.app`. "App publishing" in P4 below predates these words and means
  serving your own apps on isolated origins.
  *Withdrawn 2026-12-08 (ADR-0011 withdrawn):* there are no publications. Apps are your own or
  shared with named Lem users.
  *Amended 2026-12-09:* `lemhosted.app` is the hosted frames domain (resource frames and own tabs),
  in place of `lemhost.app`, which is retired and kept registered
  ([`frame-domain.md`](../operations/frame-domain.md)).

Until 2026-12-03 the engine was called "the agent"; older commit messages, issues, PRs and
dated notes use that word. v0.1.4 renamed what a machine and the wire carry too (`lem engine
run`, `lem-engine.service`, `gg.lem.engine`, `engine_version`, `/v1/engine/control`), with no
alias; `docs/operations/upgrade.md` ("Upgrading to v0.1.4") says what that means for a machine.
`scripts/check-terms.sh` keeps the old word out of current code and prose.

## What discovery (P0) found

Evidence reports (file:line, pinned upstream SHAs) live outside the repo in
`~/dev/lem-upstream/p0-reports/`.

- All existing suites are green, but no test opens a real WebRTC connection and remote
  viewing has never been observed working against a real app.
- Absent today and new build under any plan: terminals, execution, workspaces, CLI/local
  socket API, sharing, tenants, TURN, scoped connection permits.
- Replace: cloud identity (password accounts; the user's 24 h JWT doubles as the machine
  credential), the plaintext WebSocket relay, same-origin app framing.
- Keep as assets: tunnel v3 golden vectors and limits discipline, the Ed25519
  challenge/rotation flow, the strict port resolver, local bind-posture logic.
- BitBang (MIT, Go, Pion) is forkable; its access-code check has a clean seam for a signed
  permit. It is a one-person pre-1.0 project with security gaps the fork must close
  (TLS verification disabled, unauthenticated device registration, 24 h TURN credentials,
  no-op rate limiter, a message listener without an origin check, routing poisoning).
- p2claw (MIT, Rust) contributes patterns only: Unix-socket local API, durable route
  registry. Its wire and identity protocols are weaker than Lem's own.

## Decisions (2026-11-27)

1. **Engine:** Go, forked from a vertical slice of BitBang (transport, PTY/tmux, proxy,
   browser runtime). Conditional on the P1 spike confirming the permit adapter is
   contained. Not Rust: the reusable code is Go/Pion, and a Rust engine would mean
   rewriting it or shipping two languages.
2. **Control plane:** new, in Go, one static binary: OIDC sign-in against external
   providers, tenants, device-code enrollment, permit signing, authenticated signaling,
   short-lived TURN credentials. Replaces `cloud/signaling`; `cloud/relay` is deleted.
3. **One data plane:** the fork's protocol. Tunnel v3 and the current Service Worker are
   retired as shipped code; their vectors and limits become hardening tests.
4. **Dashboard:** stays React/TypeScript, rebuilt around a machine/resource inventory.
5. **Harbor: removed** (decided 2026-11-27, superseding "one provider"). It is an
   AI-stack-only catalog and Lem's wrapper only works with an old layout. Apps run through
   generic Compose/OCI execution; any catalog is Lem's own recipes, later. Rewriting
   existing code from scratch is acceptable wherever it serves the new goals.
8. **Sharing** is post-alpha and will be enabled from the dashboard, not by a local-only
   command. Until then every resource is owner-only.
   *Amended 2026-12-04 (ADR-0010, ADR-0011, both accepted, not built):* non-owner access comes
   through two doors, both granted from the dashboard and held by the engine: **shares** to named
   Lem users ([ADR-0010](../adr/0010-sharing-between-users.md)) and **publications** to people
   without a Lem account ([ADR-0011](../adr/0011-publishing-apps.md)). Removal may also be local
   (ADR-0010 phase 2, `lem share revoke`). The combined build order is ADR-0011 §20.
   *Withdrawn in part 2026-12-08 (ADR-0011 withdrawn before any of it was built):* publications are
   not planned. Non-owner access has one door, **shares** to named Lem users (ADR-0010, ADR-0013),
   granted from the dashboard and held by the engine. The build order is sharing's steps of
   ADR-0011 §20 (1-4 and sharing's halves of 6-7); its publishing steps are dropped.
9. **Engine defaults:** tmux prefix and copy-mode stay enabled; the installer runs
   `loginctl enable-linger` only after explicit consent; same local user = owner authority
   on the local socket; 30-day retention for the operation journal and ended terminals.
6. **Branching:** long-lived trunk `refactor/platform` (moved to `main` on 2026-12-01); parallel workstreams in worktrees
   merge into it. New code goes in new top-level directories; old components are deleted
   when their replacement passes its gate.
7. **Old backlog:** PR #53, Dependabot PRs and pre-reorientation issues are parked; close
   what is moot once the transport ADR is accepted.

## Working rules

- **End-to-end harness is the merge gate.** Docker topology: control plane, coturn, two
  engine containers, Playwright. Per-service green suites are not evidence the system works.
  *Since 2026-12-09* the merge gate is GitHub Actions' `gate` job (`.github/workflows/gate.yml`):
  one verdict over the checks `scripts/ci-paths.sh` plans for the change, the end-to-end harness
  among them; the full tier runs on every push to `main` and on a pull request that needs it.
- **Every security control has a test that fails without it.** Plant the attack, watch the
  gate fail, then land the control.
- **ADRs before code** for: transport (001), identity/enrollment/permit protocol (002),
  origin and domain layout (003), execution/workspace/local-API contracts (004).
- **Thin vertical slice before breadth.** Alpha slice: enrol two machines, sign in, open a
  persistent terminal on each, view one app, over both direct and forced-relay paths.
- **Review protocol:** implementer → adversarial reviewer → same reviewer verifies the fix.
  Revert-the-fix on sampled tests.
- **Containment:** upstream code and any installer run only in containers, never against
  this machine's HOME.
- **Provenance:** every imported upstream file is recorded with its SHA and licence in
  `THIRD_PARTY_NOTICES.md`; MIT notices are retained.
- YAGNI: no scheduler, plugin system, public edge, native QUIC, or own IdP.
  *History:* amended 2026-12-04 to allow "a public edge only as ADR-0011 bounds it" (six bounds,
  ADR-0011 §2, for publications on `lemhosted.app`); that amendment was withdrawn with ADR-0011 on
  2026-12-08, and the line above is the original rule again.

## Phases

| Phase | Work | Exit gate |
|---|---|---|
| P0 | Discovery, upstream pins, licence check | Done 2026-11-27 |
| P1 | Spike: upstream BitBang in containers, permit adapter, per-resource origins, hostile-app tests; ADRs 001–004 | ADR-001 accepted |
| P2 | Control plane, OIDC, enrollment, signed engine release; the installer work includes a smoke test of the unit templates under a real `systemd --user` (start limits, `RuntimeDirectory` removal, `NoNewPrivileges`, ordering, `KillMode`, linger: what `e2e/userd` does not model) | Two machines enrolled; cross-tenant access refused |
| P3 | Dashboard and persistent terminals | Shell survives browser disconnect and engine restart; a second account cannot attach |
| P4 | App publishing on isolated origins | Real app works direct and via TURN; hostile-app tests pass |
| P5 | Native/container workspaces, CLI and local API | Clone, run, preview, detach, reconnect |
| P6 | Compose/OCI app installs, sharing, revocation, audit | Two Compose apps installed, updated and removed with data kept; revocation bounded (defined 2026-12-04, ADR-0010 §6.5: seconds when healthy, ≤ 300 s partitioned, expiry enforced by the engine) |
| P7 | Self-host and AWS deployment, backups, signed releases | Clean self-host with upstream domains blocked |

## Status (2026-12-10, 0.1.10)

Public alpha: the hosted service runs at `app.lem.gg` with open sign-up; signed releases for Linux
(amd64, arm64) and Apple-silicon Macs; the latest is 0.1.10, released 2026-12-10.

- **Built and shipped:** sign-in with Google and GitHub (ADR-0007); install, update and signed
  releases (ADR-0005), macOS (ADR-0008); persistent terminals and apps on isolated origins, frames
  on `lemhosted.app` since 2026-12-09 (ADR-0003, ADR-0013 §7); sharing a terminal with another
  user, 0.1.7 (ADR-0010 phase 1), and an app, 0.1.9 (ADR-0013); picking an app to connect, 0.1.8;
  resources in their own tab, 0.1.10, behind `LEM_OWN_TABS` (ADR-0014); the focus guard and a
  separate relay allowance for what is shared with a user, 0.1.10 (ADR-0015 §13, §8.4).
- **Withdrawn:** publishing apps to the public (ADR-0011, 2026-12-08). Publishing is not planned.
- **Decided, not built:** several workspaces with tiled panes (ADR-0015 steps 1-8); direct-only
  connections (ADR-0016, proposed); sharing's phases 2 and 3 (ADR-0010 §11).
- **CI:** the merge gate is `gate.yml`'s `gate` job on GitHub-hosted runners (`scripts/gate.sh`
  runs its own checks locally); the full tier on every push to `main`, and on a pull request whose
  paths need it or that carries the `full-ci` label.
- **Still open:** external review of the peer-binding protocol (ADR-0002).

## Status after the alpha slice (2026-11-28)

*History:* the status as it was recorded from 2026-11-28; the current status is the section above.

On trunk and passing the end-to-end gate (`scripts/e2e.sh`, four lanes then, six now; known-failing list
empty): sign-in, enrollment of two machines, persistent tmux terminals, one published app
per machine, direct and forced-relay paths, machine revoke, sign-out.

Still open before any outside user:

- Installer and signed releases (P2 remainder), including a real `systemd --user` smoke
  test of the unit templates — the harness only models them.
- Per-resource fairness of the engine's stream budget (follow-up in progress).
- Real-browser checks the harness cannot do: Safari and iOS, third-party storage
  partitioning on a separate app domain (tests B-4, B-6, B-8), WebCrypto Ed25519 on
  Safari. These inform whether to register a second domain for app content.
- External review of the peer-binding protocol (ADR-0002).
- Per-prefix share of the control-plane handshake cap.
- Deployment (P7): nothing is deployed. The bundle is built (ADR-0006 R-1, branch
  `feat/deploy-bundle`, 2026-11-29): `deploy/control` and `deploy/turn` compose files for the two
  Lightsail instances, the nginx and `control.json` templates, coturn's entrypoint, lego's
  DNS-01 (Route 53, a scoped key) and HTTP-01 renewals, the host scripts (`deploy/bin`: start,
  renew, self-check with the 900 GB byte stop, backup, restore, maintenance), provisioning
  (`deploy/host`), and the runbooks (`docs/operations/deploy.md`, `lightsail.md`,
  `backup-restore.md`, `upgrade.md`, `self-host.md`). `scripts/bundle-test.sh` runs it all in
  containers against fakes and plants every security-relevant defect. Left before step 8: the
  owner's AWS steps (`lightsail.md`), a tagged release, the first drill.
- Done 2026-11-28 with the owner's go-ahead: the legacy trees (`server/`, `cloud/`,
  `web/local`, `web/remote`) are removed and the pre-reorientation backlog is closed.
  `README.md`, `CLAUDE.md`, `NOTICE` and `CONTRIBUTING.md` were rewritten for the new
  stack the same day.
- Tunnel v3's golden vectors (`protocol/tunnel-v3.json`) were removed with the legacy
  code and were NOT turned into hardening tests against the fork, contrary to decision 3
  and ADR-0001. They remain available at the tag `pre-reorientation` if that work is
  wanted.

- Sign-in (ADR-0007, accepted 2026-11-28 with the owner's defaults): Google and GitHub buttons,
  re-authentication by Lem's own callback time, sign out everywhere, recent sign-ins and a
  machine-added banner, on branch `feat/sign-in`, merged.
- Sign-up allowlist (ADR-0006 R-2, with ADR-0007's A-01), on branch `feat/signup-allowlist`:
  `signup: "allowlist" | "open"` is required; the hosted service started closed (it now runs
  `open`, a public alpha), and under an allowlist a sign-in no entry admits creates nothing and
  ends on a "No access yet" page (titled "Not invited yet" until 2026-12-09). Entries and the
  restore steps are `lem-control admin` commands on the host (`allow`, `disallow`, `list`,
  `revoke-sessions --all`, `raise-epochs --by N`, `revoke-machine`); no network admin API.

Measured: coturn 4.6.2 checks a TURN credential's lifetime only at the first allocation, so
a relayed session outlives its credential and no renewal is needed. Re-measured 2026-11-28 on
coturn 4.19.2 (the harness's pin since ADR-0006 R-6): the same; a relayed terminal on 1-minute
credentials still worked after 13 minutes, across Refreshes and a stale nonce (438) at 10 minutes.
