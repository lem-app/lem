# ADR-0008 implementation notes: phase 1, the installer half

Branch `feat/macos-installer` (P1.4, P1.5, P1.6 and P1.9's install step). The agent runtime half
(P1.2, P1.3, P1.7) is PR #123 and its notes are ADR-0008 §15. Nothing under `internal/agent/**`
changed here except two new template files in the tmux provider's `units/` directory, which the
agent does not embed.

## What is where

| ADR task | Code |
|---|---|
| P1.4 `launchdSupervisor` | `internal/install/launchd.go`: `NewLaunchd` implements the existing `Systemd` interface over `/bin/launchctl` in `gui/<uid>` (§6.1's table, with §14.3's exit statuses: print 0/113, bootstrap 5, bootout 3, gui domain 125; anything else fails closed). `Stop` polls `print` until 113, bounded at 20 s; `Restart` is `Stop` then bootstrap. `Show` reads the table form of `launchctl list`. `Environment` is `id -P <uid>`'s home plus `launchctl getenv` of the XDG names |
| P1.4 `darwinHost` | `internal/install/host_darwin.go` (getfsstat, `kern.procargs2`), parsers in `darwinhost.go` |
| P1.4 seam | `cmd/lem/supervisor_darwin.go` and `supervisor_other.go` (`!darwin`, the Linux code as before); `Layout.OS` selects the darwin layout |
| P1.4 per-OS names, `run/` | `internal/install/layout.go`: `~/Library/LaunchAgents`, `gg.lem.{agent,tmux}.plist`, `RunDir`, `TmuxSock`, `AgentLog` |
| P1.5 templates, renderer, verifier | `units/gg.lem.{tmux,agent}.plist` (§6.2 as written, plus an XML comment header); `internal/install/plist.go` (`renderPlist`, `parsePlist`, `checkPlist`); golden files `internal/install/testdata/plist/` |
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
  the agent will refuse a socket whose parent is group- or other-writable or foreign-owned).
  `TestSECUREMacRun` fails without the check.
- **A loaded but not running agent job is restarted** by `lem install` (bootout and bootstrap), not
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
- **S2:** `gg.lem.agent.plist` is placed only in `startAgent`, once the machine is enrolled, as Linux
  enables its agent unit only then. `--no-enroll` leaves no agent plist. A run that placed the plist
  where there was none, and whose agent does not start or become healthy, boots the job out and
  removes the plist. Revoked is the exception: the agent exits on its own there.
  `TestMacUnhealthyAgentLeavesNoPlist` covers this.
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

`lem update` in every form (also `--check` and `--rollback`), `lem install` over another installed
version (an update), `lem uninstall` typed in a Lem terminal (it would end its own terminal), linger.
The way to a new version until phase 2: `lem uninstall --yes`, then `install.sh` (the state
directory, and so the enrollment, is kept). The health check runs unchanged over launchd's `Show`;
a revoked agent (exit 3, respawned) is not told apart from a crash loop until P2.1, so it fails the
check at 60 s instead of being reported as revoked.

## What the macOS job proves, and what it does not

It proves, on a GitHub-hosted `macos-15` VM:

- **install.sh on a Mac:** the tree's `install.sh` stops at once. The test release's darwin tarball
  verifies through `install.sh` with minisign, forced; a manifest altered after signing is refused.
- **The terminal server:** `gg.lem.tmux` is bootstrapped into `gui/<uid>`, runs Homebrew's tmux on
  `run/tmux.sock`, and serves a session.
- **Before enrollment:** there is no agent plist.
- **Once the fixture's enrollment is in place:** `lem install` places `gg.lem.agent.plist` (lints,
  `V/lem`, the three variables) and bootstraps it, so both jobs are loaded.
  - With the runtime half (#123) in the tree, the health check passes and the agent writes
    `LEM_LOG_FILE`.
  - Without it, the agent exits at start, and the job checks that the failed health check takes the
    agent's plist back.
- **The rest of the lifecycle:**
  - a repair run leaves the tmux PID alone;
  - the phase-2 refusals hold;
  - `lem uninstall` leaves both jobs gone the moment it returns (the bootout poll), and HOME as
    before;
  - a bootstrap straight after the bootout succeeds.

It cannot show: TCC prompts or EPERM for a pane (the image has SIP off and pre-grants Full Disk
Access), the Local Network alert, Background Items as a user sees them, a logout, a reboot, or an
agent connected to a real control plane (none on the runner yet: phase 3). Those stay on P1.10's
manual checklist.
