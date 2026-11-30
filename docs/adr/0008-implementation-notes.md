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
  `TestSECUREMacRunDir` fails without the check.
- **A loaded but not running agent job is restarted** by `lem install` (bootout and bootstrap), not
  left to launchd's `ThrottleInterval`: `EnableNow` does nothing for a loaded job, and the job keeps
  the plist it was bootstrapped with. `Show` maps a row without a PID and last status 0 to
  "inactive" (an exit 0 is not respawned under `SuccessfulExit` false) and any other status to
  "activating".
- **The `--enable-linger` and `--disable-linger` flags are refused inside `internal/install`**
  (`ErrNotOnMacOS`), so the refusal is tested in the Linux lane; the help text is unchanged.

## Phase 1 limits (refused with "not on macOS yet", `ErrNotOnMacOS`)

`lem update` in every form (also `--check` and `--rollback`), `lem install` over another installed
version (an update), `lem uninstall` typed in a Lem terminal (it would end its own terminal), linger.
The way to a new version until phase 2: `lem uninstall --yes`, then `install.sh` (the state
directory, and so the enrollment, is kept). The health check runs unchanged over launchd's `Show`;
a revoked agent (exit 3, respawned) is not told apart from a crash loop until P2.1, so it fails the
check at 60 s instead of being reported as revoked.

## What the macOS job proves, and what it does not

It proves, on a GitHub-hosted `macos-15` VM: the real pipeline's darwin tarball verifies and installs
through `install.sh` with minisign; `gg.lem.tmux` is bootstrapped into `gui/<uid>`, runs Homebrew's
tmux on `run/tmux.sock` and serves a session; the plists lint and name `V/lem` and the three
variables; `gg.lem.agent` loads next to it; a repair run leaves the tmux PID alone; the phase-2
refusals; `lem uninstall` leaves both jobs gone the moment it returns (the bootout poll) and HOME as
before; and a bootstrap straight after the bootout succeeds. With the runtime half in the tree it
also checks that the agent wrote `LEM_LOG_FILE`.

It cannot show: TCC prompts or EPERM for a pane (the image has SIP off and pre-grants Full Disk
Access), the Local Network alert, Background Items as a user sees them, a logout, a reboot, or an
enrolled agent (no control plane on the runner yet: phase 3). Those stay on P1.10's manual
checklist.
