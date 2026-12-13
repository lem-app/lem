# ADR-0008 implementation notes: phase 1, the installer half

Branch `feat/macos-installer` (P1.4, P1.5, P1.6 and P1.9's install step). The engine runtime half
(P1.2, P1.3, P1.7) is PR #123 and its notes are ADR-0008 §15. Nothing under `internal/engine/**`
changed here except two new template files in the tmux provider's `units/` directory, which the
engine does not embed.

v0.1.4 renamed the engine's job `gg.lem.agent` to `gg.lem.engine` (and its log, marker and
`lem engine run`); these notes use the current names. ADR-0005 §6.9 says how a Mac moves over.

## What is where

| ADR task | Code |
|---|---|
| P1.4 `launchdSupervisor` | `internal/install/launchd.go`: `NewLaunchd` implements the existing `Systemd` interface over `/bin/launchctl` in `gui/<uid>` (§6.1's table, with §14.3's exit statuses: print 0/113, bootstrap 5, bootout 3, gui domain 125; anything else fails closed). `Stop` polls `print` until 113, bounded at 20 s; `Restart` is `Stop` then bootstrap. `Show` reads the table form of `launchctl list`. `Environment` is `id -P <uid>`'s home plus `launchctl getenv` of the XDG names |
| P1.4 `darwinHost` | `internal/install/host_darwin.go` (getfsstat, `kern.procargs2`), parsers in `darwinhost.go` |
| P1.4 seam | `cmd/lem/supervisor_darwin.go` and `supervisor_other.go` (`!darwin`, the Linux code as before); `Layout.OS` selects the darwin layout |
| P1.4 per-OS names, `run/` | `internal/install/layout.go`: `~/Library/LaunchAgents`, `gg.lem.{engine,tmux}.plist`, `RunDir`, `TmuxSock`, `EngineLog` |
| P1.5 templates, renderer, verifier | `units/gg.lem.{tmux,engine}.plist` (§6.2 as written, plus an XML comment header); `internal/install/plist.go` (`renderPlist`, `parsePlist`, `checkPlist`); golden files `internal/install/testdata/plist/` |
| P1.5 allowlist, `TarballName(goos, arch)` | `internal/release`: `TarballNameFor`, `(*Release).TarballFor`, `OpenArchiveFor`, `AllowedFor`, a Mach-O arm64 check. The Linux functions are unchanged and keep their behaviour |
| P1.6 `install.sh` | Darwin/arm64 and macOS 15 or later only (Rosetta and older releases refused), `launchctl print gui/<uid>`, one `brew install tmux minisign` line, `sha256sum` or else `shasum -a 256`, the tarball name from `goos` |
| P1.6 `package.sh` | The darwin tarball is built by every run. `DARWIN_IN_RELEASE=0` is the one switch that keeps it out of `OUT` and the manifest; a `lem_testkeys` build may list it with `LEM_TEST_DARWIN=1`, refused for a release build. `scripts/test/release-test.sh` checks the gate, reproducibility, the allowlist, R-13 and the Mach-O header |
| P1.9 install step | `.github/workflows/macos-installer.yml` (separate from PR #123's `macos.yml`), `e2e/macos/install-test.sh`, `e2e/macos/make-releases.sh`, `docker/macos-test-release.Dockerfile` |

## Deviations from the ADR text

- **`Host` is unchanged.** §6.1 proposed `Mounts()` and `InsideLem()` in place of `Mountinfo()` and
  `SelfCgroup()`. To keep Linux byte-for-byte and the fakes untouched, `DarwinHost.Mountinfo()`
  renders getfsstat's mounts as mountinfo lines (mount point and type are the only fields read), so
  the one tested parser serves both. `SelfCgroup()` and `OSRelease()` are empty on darwin.
- **"Inside Lem" on darwin is the `TMUX` variable**, not process ancestry: tmux sets
  `TMUX=<socket>,<pid>,<session>` in every pane, and the installer compares the socket with
  `run/tmux.sock`. It serves only uninstall's refusal; ancestry comes with the detached re-run in
  phase 2. `TMUX` joins `cmd/lem`'s `envKeys`; nothing on Linux reads it.
- **`install.sh` does not prepend `/opt/homebrew/bin:/opt/local/bin`** (§6.9). It requires tmux and
  minisign on the user's `PATH` before downloading, so `lem install` finds tmux on the same `PATH`;
  the refusal says how to put Homebrew on `PATH`. Prepending would also put Homebrew's GNU tools
  ahead of the base system's for `install.sh` itself.
- **`DarwinHost.Exe` resolves symlinks** in the `procargs2` path, as `/proc/<pid>/exe` does, so the
  existing comparisons with `existingReal(V)` work unchanged. That is right only because the plist
  names `V/lem` (§6.2); the macOS job checks it does.
- **`run/` is checked, not only created**: a real directory (O_NOFOLLOW), owned by the user, mode
  exactly 0700; one that was there already and is not is refused, never repaired (PR #123's review:
  the engine will refuse a socket whose parent is group- or other-writable or foreign-owned).
  `TestSECUREMacRun` fails without the check.
- **A loaded but not running engine job is restarted** by `lem install` (bootout and bootstrap), not
  left to launchd's `ThrottleInterval`: `EnableNow` does nothing for a loaded job, and the job keeps
  the plist it was bootstrapped with. `Show` maps a row without a PID and last status 0 to
  "inactive" (an exit 0 is not respawned under `SuccessfulExit` false) and any other status to
  "activating".
- **The `--enable-linger` and `--disable-linger` flags are refused inside `internal/install`**
  (`ErrNotOnMacOS`), so the refusal is tested in the Linux lane; the help text is unchanged.

## After review macos-installer-1

- **S1:** `run/` is created and checked right after the units verify, before `current` and before
  any plist is placed. A refusal leaves no plist, no `current` and no `~/.local/bin/lem`, which
  `TestSECUREMacRun` asserts. A fresh install whose `EnableNow(gg.lem.tmux)` fails takes the tmux
  plist back. On macOS a plist in `~/Library/LaunchAgents` is loaded at the next login whether this
  run bootstraps it or not.
- **S2:** `gg.lem.engine.plist` is placed only in `startEngine`, once the machine is enrolled, as Linux
  enables its engine unit only then. `--no-enroll` leaves no engine plist. A run that placed the plist
  where there was none, and whose engine does not start or become healthy, boots the job out and
  removes the plist. Revoked is the exception: the engine exits on its own there.
  `TestMacUnhealthyEngineLeavesNoPlist` covers this.
- **N1:** the gate has a compiled half, `release.DarwinReleased = false`.
  - `lem-release manifest` lists a darwin tarball only from a test-key build, whose lem pins test
    key A.
  - `lem-release verify` refuses any manifest that lists one. That is the publish path.
  - `TestDarwinGate` covers both. Phase 3 flips both `DARWIN_IN_RELEASE` and `DarwinReleased`.
- **N2:** `install.sh` carries `macos_builds=no`, and on a Mac it stops at once with "macOS support
  is coming; no macOS build in this release". `package.sh` sets `yes` in a release that lists the
  darwin tarball, so the macOS job's test releases run the darwin path. `release-test.sh` checks
  both forms.
- **N3:** the macOS job installs with `LEM_VERIFIER=minisign`, and a manifest altered after signing
  is refused there.
- **N4:** the "terminal server restart pending" note on macOS names launchctl bootout and bootstrap,
  not `lem update`. The health check's reasons name the plist.
- **N6:** `fetch.go` selects the tarball by GOOS (`TestMacFetchPicksTheDarwinTarball`).
- **N5, a phase-1 limit:** "inside Lem" on macOS rests on `TMUX` alone. A shell in a Lem pane with
  `TMUX` unset or rewritten (`env -u TMUX`, `sudo -u`, another spelling of the socket path) is not
  detected. `lem uninstall --yes` then boots out `gg.lem.tmux`, gets SIGHUP with its pane, and dies
  before the plists and `V/` are removed; the plists reload at the next login, and a second
  `lem uninstall` from outside Lem finishes the job. Phase 2 (P2.3) replaces this with process
  ancestry: refuse when an ancestor PID (`kern.proc`) is the `gg.lem.tmux` row's PID.

## Phase 1 limits (refused with "not on macOS yet", `ErrNotOnMacOS`)

*Lifted by phase 2 (below), except linger, which macOS does not have.*

`lem update` in every form (also `--check` and `--rollback`), `lem install` over another installed
version (an update), `lem uninstall` typed in a Lem terminal (it would end its own terminal), linger.
The way to a new version until phase 2: `lem uninstall --yes`, then `install.sh` (the state
directory, and so the enrollment, is kept). The health check runs unchanged over launchd's `Show`;
a revoked engine (exit 3, respawned) is not told apart from a crash loop until P2.1, so it fails the
check at 60 s instead of being reported as revoked.

## What the macOS job proves, and what it does not

It proves, on a GitHub-hosted `macos-15` VM:

- **install.sh on a Mac:** the tree's `install.sh` stops at once. The test release's darwin tarball
  verifies through `install.sh` with minisign, forced; a manifest altered after signing is refused.
- **The terminal server:** `gg.lem.tmux` is bootstrapped into `gui/<uid>`, runs Homebrew's tmux on
  `run/tmux.sock`, and serves a session.
- **Before enrollment:** there is no engine plist.
- **Once the fixture's enrollment is in place:** `lem install` places `gg.lem.engine.plist` (lints,
  `V/lem`, the three variables) and bootstraps it, so both jobs are loaded.
  - With the runtime half (#123) in the tree, the health check passes and the engine writes
    `LEM_LOG_FILE`.
  - Without it, the engine exits at start, and the job checks that the failed health check takes the
    engine's plist back.
- **The rest of the lifecycle:**
  - a repair run leaves the tmux PID alone;
  - the phase-2 refusals hold;
  - `lem uninstall` leaves both jobs gone the moment it returns (the bootout poll), and HOME as
    before;
  - a bootstrap straight after the bootout succeeds.

It cannot show: TCC prompts or EPERM for a pane (the image has SIP off and pre-grants Full Disk
Access), the Local Network alert, Background Items as a user sees them, a logout, a reboot, or an
engine connected to a real control plane (none on the runner yet: phase 3). Those stay on P1.10's
manual checklist.

# Phase 2: update, rollback, uninstall parity

Branch `feat/macos-phase2` (P2.1 to P2.5, and V1 to V3 of review macos-installer-1). Linux takes
every old branch: each new one is behind `Layout.darwin()`, and the names the Linux code passes are
the same strings as before (`in.Layout.engineUnit()` is `lem-engine.service` there).

## What is where

| ADR task | Code |
|---|---|
| P2.1 health | `health.go`: the same loop over launchd's `Show` (a PID, `Host.Exe` under `V/`, the PID unchanged for 20 s, `status.json`'s pid when the old engine was connected). On darwin a row without a PID and last status 3 is "revoked" only with the engine's own record, the state directory's `revoked` file (`enginestate.go` `revokedOnDisk`); status 3 without it is a crash loop and fails at 60 s |
| P2.2 update | `update.go`: the phase-1 refusal is gone, and so is `lem install`'s over another version. `finishUpdate` treats a placed `gg.lem.engine.plist` as the enabled engine; `placeUnits` re-renders it with the rest once it exists (it names `V/lem`), and `Restart` is launchd's bootout, polled until `print` exits 113, then bootstrap. `restartTerminals` restarts `gg.lem.tmux` only with `--restart-terminals`; otherwise the note says "next login, or lem update --restart-terminals" |
| P2.2 rollback | `update.go` `rollback`: §6.7's five steps through the same code: `Stop` (bootout, waited for), the floor, failed mark and `current` back, `placeUnits(target, …, failed)` (the previous version's plist, naming its own `lem`), `Start` (bootstrap) and the health check. A machine never enrolled has no engine plist, and nothing is started. The "rollback failed" hint names the engine log |
| P2.3 inside Lem | `macos.go` `insideLemDarwin`: `TMUX` naming the Lem socket, or an ancestor (`DarwinHost.Ancestors`, `kern.proc.pid` `e_ppid`) that is the `gg.lem.tmux` or `gg.lem.engine` row's PID. Unreadable rows or ancestry count as inside: the re-run outside is safe from anywhere |
| P2.3 detached re-run | `cmd/lem/supervisor_darwin.go` `detachedLaunchd.RunTransient` → `spawnDetached`: `Setsid`, stdin `/dev/null`, output to a new 0600 file (`O_EXCL\|O_NOFOLLOW`), `TMUX` and `TMUX_PANE` removed, not waited for. `uninstall.go` `reRun` prints `tail -f <log>` |
| P2.4 status | `status.go` `DarwinReport`: both jobs' rows (running with PID, loaded and not running with the last status or signal, not loaded), the lifetime line, the engine log. `cmd/lem` `platformStatus` prints it after `Report`, whose interrupted-update check already goes through `Host.Exe` |
| P2.5 launchd fake | `installtest.Systemd.Launchd`: loaded is bootstrapped; a bootstrap needs the plist and runs the program it names (not `current/lem`); `Stop`/`Restart` boot out; `EnableNow` leaves a loaded job alone; no "failed", start limit or restart counter; an exited engine is a row without a PID. `macMachine` turns it on, so the phase-1 tests run over it too |
| V1 | `install.go`: the tmux plist is taken back after a failed bootstrap when no file was there before this run (`Lstat` before any placement), on a repair or an update as on a first install |
| V2 | `lem-release verify` refuses an `install.sh` without the line `\tmacos_builds=no` while `DarwinReleased` is false (`TestDarwinGateInstallScript`) |
| V3 | `TestDarwinGateOwnersAgree` reads `scripts/release/package.sh` (now in the go-test image's context) and requires exactly `DARWIN_IN_RELEASE=0` while `DarwinReleased` is false, `=1` once true |

## Decisions and deviations from the ADR text

- **The re-run's log is `~/Library/Logs/lem-<command>-<unix time>.log`**, not
  `~/.local/state/lem/<name>.log` (§6.1). The state directory is the engine's, and the installer never
  writes there (ADR-0005 §6.5); `lem uninstall --purge-state`, the very command being re-run, renames
  it while the re-run writes, so the printed path would be wrong. `~/Library/Logs` is the user's log
  directory on every Mac (Console.app shows it), nothing of Lem's removes it, and so the log of an
  uninstall outlives the uninstall, as the journal does on Linux.
- **The spawn is in `cmd/lem`**, wrapping the launchd `Systemd`: nothing below main executes a
  command (`TestNoEnvironmentOrExecBelowMain`). `launchd.RunTransient` itself returns an error.
- **The re-run must know it is outside.** Its parent, the `lem` typed in the pane, may not have exited
  when the re-run checks its ancestry, which then still reaches the tmux job; `TMUX` is removed but
  ancestry alone would re-run it again, forever. `DarwinHost.Detached` (the process leads its own
  session, `getsid(0)` is its PID, and has no controlling terminal, `e_tdev` is `NODEV`) comes first:
  that is exactly what `setsid` made, and what neither a pane's SIGHUP nor launchd's bootout of the
  tmux job reaches. A command typed in a pane never leads its session (the shell does). Not
  covered: `exec lem uninstall` typed in a pane makes `lem` the session leader, but it keeps the
  pane's terminal, so it is not detached and is re-run as it should be.
- **"Revoked" needs the engine's record**, as §6.7 says ("only when the engine's own status.json or log
  says so"). The `revoked` file is used, not `status.json`: it is the engine's durable record
  (`devstate.RevokedFile`), written before the exit, while `status.json` is a report another start
  may overwrite.
- **The engine plist is placed by an update only where it was placed before.** §6.7 says "place
  `gg.lem.engine.plist` (with `V/lem`)"; on a machine installed with `--no-enroll` there is none, and
  placing one would enable an engine that cannot run (review macos-installer-1, S2). Such an update
  restarts nothing, and its rollback starts nothing.
- **`lem status` runs `launchctl list`** (read only) for §6.8's rows; `Report` stays free of commands
  and the darwin lines come from `DarwinReport` over the `Systemd` interface.
- **The health check is the Linux loop unchanged** but for the revoked case and a reason text: launchd's
  `Show` already maps the row (no "failed", `NRestarts` 0), so PID churn resets the 20 s and a crash
  loop takes the full 60 s, as §6.7 expects.

## What the macOS job adds (`e2e/macos/install-test.sh`)

On the `--no-enroll` machine: `install.sh` of v0.2.0 over v0.1.0 is an update (no engine plist, the
tmux PID unchanged); `lem uninstall --yes` typed in a Lem pane with `TMUX` unset re-runs detached,
the pane ends with the terminal server, and the re-run's log in `~/Library/Logs` ends with
"Lem is uninstalled". On the enrolled machine: `lem update --from v0.2.0` while every 0.2.0 engine is
SIGKILLed as it appears fails its health check and rolls back (current 0.1.0, the plist and the
running process 0.1.0/lem, the tmux PID unchanged); the update again is healthy (0.2.0/lem in the
plist and in `ps`); `lem status` shows both rows with their PIDs; `lem update --rollback` returns to
0.1.0; only `--restart-terminals` gives `gg.lem.tmux` a new PID.

## After review macos-phase2-1

- **S1:** `lem-release verify` requires that `install.sh` has exactly one line naming
  `macos_builds=`, and that it is `\tmacos_builds=no`, while `DarwinReleased` is false. A `no` line
  followed by a `yes` one, `${macos_builds=…}`, or a second `no` line is refused
  (`TestDarwinGateInstallScript`).
- **S2:** three controls get tests that fail without them:
  - the 20 s PID stability (`TestMacHealthNeedsAStablePID`, with a fake engine that KeepAlive
    respawns every 10 s, `installtest.Engine.RespawnEvery`);
  - the job's process being the new `V/lem` (`TestMacHealthNeedsTheNewVersion`, where the new job
    reads as 0.2.0's binary);
  - "inside Lem" when `launchctl list` cannot be read (`TestMacInsideLemReRunsDetached/list`,
    `installtest.Systemd.ShowErr`).
- **N1:** `DarwinHost.Detached` also requires that none of fds 0-2 is a pipe or a socket. The re-run
  has `/dev/null` and a log file there. A terminal-less session leader whose output is a pipe into
  something the bootout ends is no longer taken as outside, and falls through to `TMUX` and
  ancestry. `TestDarwinHostAncestry` runs a setsid child with stdout a pipe, which must not read as
  detached.
- **N3:** the next re-run removes re-run logs older than 30 days (`cmd/lem/rerunlog.go`): only regular
  files named `lem-<word>-<digits>.log` in that directory (`TestPruneReRunLogs`, in the Linux lane).
- **N4:** a failed bootstrap reads `launchctl print-disabled gui/<uid>` (read only, and only then). If
  the label is listed `=> disabled` (`=> true` before macOS 13), the error says the job is turned off
  in Login Items and how to turn it on, and so does the update's rollback reason
  (`TestLaunchdBootstrapSaysDisabled`). Not verified on a Mac: that turning "lem" off in Login Items
  shows in `print-disabled`, and the exit status of such a bootstrap. Both go on P1.10's manual
  checklist. Any other answer adds nothing to the error. **Superseded by the owner's checks (F7):**
  the toggle shows nothing in `print-disabled`, and the bootstrap succeeds. The print-disabled
  reading stays (it costs nothing, and `launchctl disable` does show there); the Login Items case is
  now detected before any bootstrap, see F7 under "Owner's checks on a real Mac".
- **N5:** `TestDarwinGateOwnersAgree` binds every assignment of `DARWIN_IN_RELEASE`, indented,
  `export`ed or `readonly`. It stays a consistency check: the gate is `verify`'s refusal of a darwin
  tarball.
- **N2, N6:** left as notes. `O_NOFOLLOW` beside `O_EXCL` is belt and braces. `lem status`'s
  interrupted-update line uses `status.json`'s PID, as on Linux.

# Phase 3: release-ready, the gate still closed

Branch `feat/macos-phase3`. Shipping Macs is now one small reviewed change, prepared separately on
`feat/macos-release-gate` and not merged until the owner's checks on a real Mac
(`docs/macos/manual-checks.md`) are done and recorded here.

Linux: this branch changes no Linux packaging. A release build's published assets are made as
before, and its manifest lists the same files. The one difference is `SHA256SUMS`, which is not
published: it gains the line `unreleased/lem_V_darwin_arm64.tar.gz`. The flip itself changes no
Linux byte: `release-test.sh` rehearses it (the ceremony tree with exactly the three owners
flipped) and compares the Linux engine tarballs and the control-plane tarball with the unflipped
build byte for byte; `install.sh` differs in its `macos_builds` line only, as intended. The
rehearsal found that the constant, where it was (`internal/release`, which `lem` links), changed
the engine's Go build ID and so both Linux binaries; it now lives in `lem-release`.

## What is where

| Item | Code |
|---|---|
| R-08 covers darwin | `package.sh` writes the darwin tarball, while the gate is closed, to `OUT/unreleased/` and lists it in `SHA256SUMS` (now every file under `OUT`, by `find`), never in the manifest. `release-build.sh` (the maintainer) and `release-check.yml` (CI) build the same `docker/release.Dockerfile`, so `release_compare` compares the darwin bytes strictly, as any engine asset; `release-publish.sh` uploads only what the manifest lists, so `unreleased/` is never published. `release-test.sh`: a build whose only change is a darwin-only Go file is an R-08 mismatch on the darwin tarball and on nothing else |
| The three owners | `DARWIN_IN_RELEASE` (package.sh), `DarwinReleased` (now in `internal/release/cmd/lem-release`, moved from `internal/release`), and the tree's `install.sh` line `\tmacos_builds=no`/`yes`. `TestDarwinGateOwnersAgree` ties all three. `package.sh` refuses a tree whose `install.sh` disagrees with `DARWIN_IN_RELEASE` (or mentions `macos_builds` on a third line); only a test-key build with `LEM_TEST_DARWIN=1` while the gate is closed turns `no` into `yes` in its own copy |
| `verify`, both states | `verifyGate(released, …)` and `manifestGate` take the state as a parameter; the command line (`run`) passes the constant, and only it (`TestDarwinGateCLI`). The tests call both states directly: closed, a listed darwin tarball is refused (as before); open, **every** release must list one, its `lem` must pin the key and not test key A, and `install.sh` must say `yes`. `TestDarwinGateOpen` tests the open state now, before the flip |
| N7 | `darwinScript`: every line mentioning `macos_builds` (not only `macos_builds=`) must be, verbatim, the one assignment the state wants or the one guard line `[ "$macos_builds" = yes ] \|\| die …`, each exactly once |
| N8 | `TestPruneReRunLogs` ages the symlink itself with `unix.Lutimes`, and checks it is old, so only the regular-file check keeps it |
| P3.4, R-10 on macOS | `release-verify.yml` job `macos` (macos-15 arm64): if the published manifest lists the darwin tarball, `e2e/macos/shipped-test.sh` installs it with `curl -fsSL …/install.sh \| sh -s -- --version vX --no-enroll` from GitHub, checks the installed `lem` (version, `--keys` is `lem-release.pub`'s ID, no test build, no `com.apple.quarantine`, the linker's ad-hoc signature, `codesign --verify --strict`), `gg.lem.tmux` running and no engine plist, `lem status`, `lem update --check` and `lem update --version vX` against GitHub (production key, Go's TLS), and `lem uninstall --yes`. Not listed: a notice, and the job ends there; listed nowhere while the tag's tree says `DarwinReleased = true`: the job fails |
| The same steps now | `macos-installer.yml` job `shipped` runs `shipped-test.sh` on a fresh VM over the test releases (served by `fixture-darwin-arm64`, now built beside them): `curl \| sh` of v0.1.0, `lem update` fetching v0.2.0 over HTTPS (the test CA in the VM's System keychain, since Go on darwin asks the system trust store), `--rollback`, uninstall |
| P1.10, phase 2's open items | `docs/macos/manual-checks.md` |

## Decisions and deviations

- **The unreleased darwin tarball is kept in `OUT/unreleased/`**, not only its hash: `SHA256SUMS`
  then names files that exist, and `sha256sum -c SHA256SUMS` works in `dist/vX.Y.Z/`. A
  subdirectory, so that nothing that takes the top-level files (the publish copies only what the
  manifest lists) can pick it up by accident. The installer harness's test releases drop it.
- **`DarwinReleased` moved from `internal/release` to `lem-release`.** Only the tool reads it, and
  in `internal/release` its flip changed the engine binaries' Go build ID (a linked package's
  source changed). Where it is now, the flip provably touches no Linux byte, which the rehearsal
  checks.
- **The flip includes `install.sh`'s line**, so the tree's `install.sh` says `yes` once the gate is
  open, and `package.sh` no longer rewrites it in a release build. Before, `package.sh` rewrote
  `no` to `yes` in any build that listed the tarball; a release build after the flip would have
  depended on that rewrite. Now the tree is the truth and the build checks it.
- **`verify` with the gate open requires the darwin tarball.** ADR-0008 did not say what a release
  without one means once Macs are supported: every Mac's `lem update` would then fail to find its
  tarball. The publication gate refuses it.
- **The macOS release-verify job is skipped by the manifest**, not by the workflow's own state: a
  release published before the flip has no darwin tarball, and a `workflow_dispatch` of an old
  tag must not fail. The tag's tree decides whether that is allowed.
- **P3.2 and P3.3 are not done here**: no control plane, fake IdP or probe runs on the macOS
  runner, so no CI job connects a Mac engine to a control plane, opens a terminal or an app through
  it, or checks T4 across an update. The owner's checks do that against `https://app.lem.gg`
  (steps 3, 6, 7, 8). The gate's flip does not wait for P3.2/P3.3; they remain the follow-up that
  would make it a CI property.
- **A finding for §6.10 (TLS with a private CA):** macOS's trust evaluation, which Go's
  `crypto/x509` uses on darwin, refuses a TLS server certificate valid for more than 825 days.
  The installer fixture's leaf was valid for ten years, and would have failed `lem update` on a
  Mac although `curl` (with `CURL_CA_BUNDLE`) accepted it. It now lives a year. The same applies
  to a self-hosted control plane with a private CA: its server certificate must be valid for 825
  days or fewer, have `serverAuth` and a SAN, or a Mac's engine will not connect. The self-host
  docs should say so when Macs ship.

## After review macos-phase2-1 (N7, N8): planted failures

Each plant in a fresh copy of the tree in the go-test image, `--network none`:

| Plant | Result |
|---|---|
| `pruneReRunLogs` without `IsRegular()` | caught by `TestPruneReRunLogs` ("lem-update-1600000000.log: removed true, want false"); missed by the test before this change |
| `darwinScript` keyed on `macos_builds=` again (guard line allowed) | caught: `+=`, `for … in`, `read`, `unset`, `export` and a comment, in both gate states |
| `darwinScript` without the one-guard-line rule | caught: no guard, the guard twice (both states) |
| `verify`, open: a release without the darwin tarball | caught, `TestDarwinGateOpen` |
| `verify`, open: `install.sh` still checked for `no` | caught, `TestDarwinGateOpen` |
| `verify`, open: the darwin `lem`'s pins unchecked | caught, `TestDarwinGateOpen` (another key; test key A) |
| `verify`, closed: a listed darwin tarball accepted | caught, `TestDarwinGate` |
| `install.sh` flipped alone; `DarwinReleased` flipped alone | caught, `TestDarwinGateOwnersAgree` |
| `package.sh`: the unreleased darwin tarball kept out of `OUT` and `SHA256SUMS` (the old behaviour) | caught by `release-test.sh`'s darwin-only R-08 check: the comparison then names the source tarball and the manifest, never the darwin tarball |
| `package.sh` without the `install.sh` agreement check | caught: a tree whose `install.sh` says `yes` with `DARWIN_IN_RELEASE=0` builds |

## After review macos-phase3-1

- **S1:** no variable any more. `verifyGate(released, …)` and `manifestGate(released, …)` take the
  gate's state; `run` (what `main` calls) passes `DarwinReleased` and is the only caller outside
  tests. `TestDarwinGateCLI` runs `lem-release verify` and `manifest` through `run` and requires
  each outcome to follow the constant. Planting `run` passing `true` fails it.
- **S2, S3:** `docs/macos/manual-checks.md` runs in a throwaway standard account (`lemcheck`),
  created in step 0 and deleted with its home in step 15, with a bail-out section; it warns that
  the test build trusts test key A, whose secret is public. Step 1 pins the commit, finds the run
  by `headSha` and downloads by run ID and name pattern; no `mkdir -p` over an existing directory;
  Full Disk Access (system-wide) is revoked explicitly; the end is a residue listing that must be
  empty.
- **N1:** `verify` refuses a manifest listing any file outside the closed set (install.sh, the
  source tarball, the two Linux tarballs, the optional control-plane tarball, the darwin tarball
  exactly when released): `TestVerifyClosedSet`, both states.
- **N2:** `package.sh` compares the guard line verbatim too (`release-test.sh`: a guard ending in
  `|| true` is refused).
- **N3:** `darwinScript`'s comment says it is a tripwire, not a proof.
- **N4:** release-verify's macOS job holds `GH_TOKEN` in the gate step only.
- **N5:** `macos-installer.yml`'s `shipped` job also runs `shipped-test.sh` without
  `--update-mirror` (release-verify's path, against the mirror); its path filter includes
  `release-verify.yml`. `shipped-test.sh` now treats "never enrolled" as fresh (a state directory
  without `enrollment.json` may remain from the first run).
- **N7:** both release-verify steps pad the key ID to 16 digits, as `release-publish.sh` does.
- **N9:** stale comments naming `release.DarwinReleased` fixed.

Planted (each in a fresh copy, go-test or release-test image, `--network none`):

| Plant | Result |
|---|---|
| `run` passes `true` to `verifyGate`, the constant still false | caught, `TestDarwinGateCLI` (both releases judged by the open rules) |
| `run` passes `true` to `manifestGate` | caught, `TestDarwinGateCLI` (a release build's darwin tarball listed) |
| `closedSet` not called | caught, `TestVerifyClosedSet` (every extra name accepted) |
| `package.sh` without the verbatim guard comparison | a tree whose guard ends in `\|\| true` builds; with the comparison it is refused (`release-test.sh`) |

# The gate opened

Branch `feat/macos-release-gate`: the three owners flipped together (`DARWIN_IN_RELEASE=1`,
`DarwinReleased = true`, `install.sh`'s `macos_builds=yes`), the README's macOS section, the
runbook, ADR-0008's status and ADR-0005 §10's macOS row. Nothing else changes: every check this
needed ran in phase 3 (the rehearsal in `release-test.sh`, `TestDarwinGateOpen`), and Linux bytes
are untouched.

# Owner's checks on a real Mac

First run of `docs/macos/manual-checks.md`, 2026-12-01: Apple M3 Max, macOS 26.3.1, SIP and
FileVault on, a standard account. All steps 0 to 15 ran (summary: "The full run" below).
Fixed from it: F2 (the installer names "App Background Activity", and macOS 15's
"Background Items Added"), F5 (`lem update` says when the health check starts and not to interrupt
it), F6 (an interrupted rollback is named in the direction it was going), and the checklist's
deviations D1 to D8.

- **F1, Gatekeeper (§3.3, P1.10).** A quarantined ad-hoc `lem` executed from zsh is **not**
  assessed on macOS 26.3.1: it runs, exit 0, with a hand-written `0083` mark, with a copy re-signed
  for a fresh cdhash, and with a real Safari download, all with Terminal off in Developer Tools and
  Terminal relaunched. The same file double-clicked in Finder **is** blocked ("“lem” Not Opened.
  Apple could not verify “lem” is free of malware …"). So `xattr -d` matters for Finder launches
  only. Terminal was on in Developer Tools in a new standard account; with it on, nothing Terminal
  starts is assessed.
- **F3, re-notification on every update and rollback (§6.7, §6.11). Known issue, fix deferred.**
  Each update and each rollback shows "App Background Activity" again, presumably because the
  engine plist's executable path is versioned (`…/lem/<version>/lem`); BTM on the macOS 15 runners
  kept one entry across such a change, so the alert, not the entry, is what repeats. A stable path
  (`…/lem/current/lem`) would likely avoid it, but changes what launchd runs mid-swap and what the
  health check compares; not before the gate.
- **F4, Local Network (§6.11, Q9).** Asked when the engine first started during the install, not at
  the first app. nehelper logs `Local network allowed by preference for lem (a.out), but received
  prompt`: the permission is keyed on the code-signing identifier `a.out` (the linker's default for
  an ad-hoc binary) and shown to the user as **"lem"**, which answers Q9. It survived
  0.1.0 → 0.2.0 → 0.1.0 without being asked again.
- **F7, Login Items "off" (§6.11, N4). Fixed: the user's choice is respected.** The toggle unloads
  `gg.lem.engine` and marks its BTM entry `disallowed`; `launchctl print-disabled` shows nothing, and
  `lem update` used to bootstrap the plist again, so the engine ran while Settings showed it off.
  Now "off" is the engine's plist in `~/Library/LaunchAgents` with its job not loaded in the gui
  domain (`launchctl list` has no row) and no "Lem stopped itself" marker (below): no administrator, no `sfltool`. Then `lem update`,
  `lem update --rollback` and `lem install` over an install (another version or a repair) install
  and switch the version and re-render the plist to name it, but neither bootstrap nor
  health-check the engine and do not roll back; they exit 0 and say: Lem is turned off in System
  Settings > General > Login Items & Extensions, the version is in place and starts when "lem" is
  turned back on there (and, if it already shows on, log out and in, or toggle it off and on).
  `lem status` prints `gg.lem.engine: not loaded: off in Login Items (…)` for a placed, unloaded
  plist (the same for `gg.lem.tmux`). "Off" is read when an update or `--rollback` begins, before
  the run boots anything out, and kept in the pending record (`EngineOff`, JSON key `agent_off`:
  ADR-0005 §6.9), so a resumed run decides as the first did. Cases:
  - a crashed engine: launchd keeps it loaded (KeepAlive), so it is not off and is restarted;
  - a revoked engine that booted its own job out (F9): its marker (`install.StoppedItself`) says
    so, and that is not off: update, rollback and install start the job (and clear the marker
    first, after "off" was read); `TestMacStoppedItselfIsNotOff`;
  - a fresh install, or a machine never enrolled: no engine plist, so not off;
  - an update killed between its bootout and bootstrap, or a `--rollback` killed after its bootout:
    "off" was recorded false before, so the resume starts the engine;
  - `lem install` killed between placing the engine plist and bootstrapping it (the first enrolled
    run), or between the bootout and bootstrap of its own restart, or a `launchctl bootout` by
    hand: indistinguishable without BTM, read as off; the message says what to do (log out and in,
    or toggle "lem" off and on);
  - `gg.lem.tmux` is not looked at: `lem update` restarts it only with `--restart-terminals`.
    `lem install`'s `EnableNow` of a tmux job turned off in Login Items still bootstraps it (not
    covered by the owner's decision).
  Tests: `TestMacLoginItemsOff` (update, `--rollback`, install over another version and a repair,
  `lem status`, turned on again), `TestMacLoginItemsOffFalsePositives`; the macOS installer test
  boots the engine job out before an update and a `--rollback` and checks it stays not loaded.

## Steps 9 to 15: F8, F9, F10 fixed; checklist D9 to D12

The run's steps 9 to 15 (`docs/macos/owner-checks-2026-12-01.md` on `feat/macos-release-gate`)
found F7 to F10. F7 (the Login Items toggle undone by `lem update`) is fixed above.

- **F8, a revoked engine with an attached terminal never exited (blocker).** Shutdown waited in
  `resources.(*Manager).Close` for the attachment's release, which runs only once `wait4` on the
  `tmux attach` child returns. `OnReset` had cancelled the output pump, so nothing read the PTY
  master; the killed child was a session leader with output queued for its terminal, and macOS
  drains that before an exit completes; the master is closed only after the exit. Fixed in three
  places, each with a test that fails without it:
  - the fork's `ShellHandler` drains the master itself from `OnReset` and `Close` on
    (`drainTerminal`, ledger entry in `docs/fork/UPSTREAM.md`). It reads, not closes: while a
    blocking read is in progress Go's `os.File.Close` does not take effect, and on macOS the PTY
    master is a blocking descriptor. The drain stops at its first read after the child is reaped
    (and at the master's EOF or error), so it cannot keep reading for a descendant that still
    writes to the terminal; a descendant that holds the slave and stays silent holds it in that
    read, as it held the cancelled pump before. `TestCloseLetsAClientWithPendingOutputExit`
    (attach): a client that writes 1 MiB on SIGHUP then exits 7. Without the drain it is killed
    after the 2 s grace on Linux; on macOS the killed client would not finish exiting (the F8
    shape). With it, it exits 7 at once, on both.
  - `Manager.Close` waits at most 10 s for the releases (`closeWait`); a release that never comes
    is logged and the engine exits. `TestCloseDoesNotWaitForeverForARelease` checks that the release
    was reached and that Close returned only after the bound.
  - `attach.Stream.Close` closes the stream to its user **first**, then signals the client. Before,
    any `Write` during the handler's grace (up to 3 s) still reached the terminal. Now a `Write`
    or `Resize` that *starts* after `Close` has started is refused
    (`TestSECURENoInputOnceCloseHasStarted`). One that passed the check just before may still
    complete, even late if it was blocked on a full PTY input queue. From the network only a frame
    already in dispatch can do that: revocation closes the lease and the SWSP session (which stops
    all dispatch) before the engine shuts down. Every shutdown (revocation, SIGTERM from
    `lem update` or launchd, `terminal.stop`, a lease end, a browser FIN) takes this same
    `Stream.Close` path. After an end from the engine's side, the browser's FIN usually carries an
    empty trailer (the stream closes before the client's exit is known); nothing reads it there.
  The attach tests run on the macOS job too (`macos.yml`).
- **F9, revoked-engine respawn noise (§12 Q4).** Decided: on exit status 3, an engine launchd
  started as `gg.lem.engine` (its `XPC_SERVICE_NAME`, compared with `install.EngineLabel`, from which
  the installer's plist name is derived) boots its own job out: `stopRevokedJob` (`cmd/lem/engine.go`)
  calls `selfBootout` (macOS: `launchctl bootout gui/<uid>/gg.lem.engine`, SIGTERM ignored so the
  status stays 3; bootout is asynchronous, so the engine does not wait on its own removal; nil
  elsewhere). Only with the engine's `revoked` record on disk (N4): without it the health check
  could not tell the exit from a crash, and launchd's respawning stays the safe default. The
  alternative, logging only once while launchd goes on respawning, still wakes the Mac every 30 s
  forever and needs a "logged already" record. With bootout the job stays down until the next
  login (one run, three log lines, the bootout again), `lem enroll`, `lem install` or `lem update`.
  That matches Linux, where `RestartPreventExitStatus=3 4` leaves the unit stopped until the next
  boot or login. The health check takes "no row, and the engine's `revoked` file" as revoked too,
  since the row may be gone before the loop sees `- 3` (`TestMacRevokedDuringUpdate`).
  `TestDarwinRevokedJobBootsItselfOut` runs a KeepAlive job of the test binary on the macOS job:
  one run, then not loaded, not respawned. `TestRevokedEngineBootsItsJobOutOnlyUnderItsLabel` runs
  `lem engine run` with the bootout replaced: once on exit 3 under the label, never otherwise.
- **"Lem stopped itself" (F9 with F7).** A self-bootout leaves the plist placed and the job not
  loaded, which is also what turning Lem off in Login Items leaves (F7: then `lem update` installs
  but does not start the engine). Before the bootout the engine writes `~/.local/lib/lem/engine-stopped-itself`
  (`install.MarkStoppedItself`; no bootout if that fails). It is in the library, not the state
  directory, because re-enrolment moves the state directory aside, and every command has the
  layout that names it; uninstall removes it. `install.StoppedItself(layout)` is the test: marker
  present means start the job, no marker with the plist placed and the job not loaded is the
  user's "off". `lem enroll` on macOS starts a job that stopped itself and clears the marker (before
  F9 KeepAlive's respawn picked up the new enrollment); the installer clears it before it starts
  the job (install, update, rollback), and a still-revoked engine writes it again.
  `TestAfterEnrollStartsOnlyAJobThatStoppedItself`, `TestMacStoppedItselfMarker`.
- **F10, `lem status` showed a dead engine's PID.** `engine: not running (pid N was the last run's)`
  whenever the PID is not alive, whatever the last control state.
- **D9 to D12** are applied to `manual-checks.md`: step 9 records BTM's Disposition (admin
  account) and ends on 0.1.0 whichever way the update while off went; step 12 has a terminal
  attached at the removal, expects the bootout, says how to take the stacks if the engine hangs,
  and ends by enrolling again (`lem enroll` starts the job that stopped itself); step 13's pane is typed by hand and logged with `pipe-pane`; step 15 checks
  `/Users/lemcheck` after `sysadminctl -deleteUser` and says how to remove it, one short command
  per line.

## The full run (steps 0 to 15)

Run of 2026-12-01: an Apple M3 Max on macOS 26.3.1 (25D771280a), SIP and FileVault on; commit
`refactor/platform` `6ca14591a011bfffb6569b06704579ced7316570`, `macos-installer.yml` run
46599556407; a throwaway standard account `lemcheck`; the other device a phone on mobile data, so
every connection was relay-only. All steps 0 to 15 ran. Full results, dialogs' wording, deviations
and evidence: [`docs/macos/owner-checks-2026-12-01.md`](../macos/owner-checks-2026-12-01.md).

**As expected:** the `curl | sh` install, verification and enrollment (3); BTM entries and Login
Items (4, without the `visible` flag); a terminal and an app from another device (6, 7); update and
rollback, tmux kept (8); logout and login (10); reboot with FileVault, down until the user logs in,
new boot session and socket (11); the detached uninstall typed in a Lem terminal, Login Items
emptied at once (13); no residue, and BTM keeps no entry for the deleted user (15).

**Dialogs:** "App Background Activity — “lem” can run in the background" (not "Background Items
Added"), at install and again at every update and rollback; Gatekeeper "“lem” Not Opened" from
Finder only; "“tmux” would like to access files in your Desktop folder" (and Downloads); Local
Network asked once, at install, shown as "lem" and keyed on the code-signing identifier `a.out`.

**Findings:**

- **F8 (blocker):** a revoked engine with an attached terminal never exits: shutdown waits on the
  `tmux attach` child, which waits for its tty output to drain.
- **F7:** turning `lem` off in Login Items is invisible to `launchctl print-disabled`, and the next
  `lem update` starts the engine again while System Settings shows it off (N4's assumption fails).
- **F1:** a quarantined ad-hoc `lem` run from a shell is not assessed by Gatekeeper on macOS 26;
  only a Finder launch is blocked (P1.10, §3.3).
- **F2, F3:** the notification's wording changed, and it repeats on every update and rollback,
  likely because the engine's path is versioned.
- **F4:** Local Network is asked at install (Q9: users see "lem").
- **F5, F6, F9, F10:** a silent update health check; a resume message naming the wrong direction;
  a revoked engine respawning every 30 s with 2 log lines (Q4); `lem status` printing a stale PID.

The checklist needs twelve fixes (D1 to D12), the first a blocker: the release server needs
`/etc/lem-installer-test`. All twelve are applied. F8 is fixed (#143) and F7 decided and fixed (#144: Lem off in Login Items stays off), so the gate opens.
