# ADR-0008: Lem Engine on macOS (launchd)

- **Status:** Accepted, with the darwin release gate opened (branch `feat/macos-release-gate`)
  after the owner's checks on a real Mac (`docs/macos/manual-checks.md`, results in
  `0008-implementation-notes.md`). Macs ship from the first release that includes this change.
  Revision 2's spike is §14; §12 lists the owner's decisions; P3.2 and P3.3 remain open (§11).
- **Date:** 2026-11-29 (revision 2: 2026-11-30)
- **Deciders:** project owner
- **Number:** the brief asked for `0007-macos-agent.md`. ADR-0007 is already taken by
  `0007-step-up-authentication.md` (accepted 2026-11-28), so this is ADR-0008.
- **Depends on:** ADR-0004 (§4.1.1 tmux server, §4.2 loopback guard, §11 privilege model, T35),
  ADR-0005 (§4 artifacts, §6 installer, §8 updates, §10 platforms, Q5).
- **Amends, if accepted:** ADR-0004 §4.1.1 and §11, and T35 ("`systemd --user` absent"
  becomes "no supported supervisor"). ADR-0005 §2.7, §4.1, §6.2, §6.3, §10 (the macOS row) and Q5's
  premise. §13 lists the exact edits.
- **Scope:** the engine `lem` on **Apple silicon** (darwin/arm64), installed per user by `install.sh`.
  No GUI app, no menu-bar item, no `.pkg`, no Homebrew formula. Intel Macs are out of scope (§12 Q2).

Evidence marks:

- **[V `path:line`]**: read in this tree at `fbda6b2` (`refactor/platform`).
- **[X]**: reproduced in a container for this ADR (§5).
- **[P n]**: a primary source in Appendix A, read 2026-11-29.
- **[A]**: assumed, not verified. Every [A] that matters is a task in phase 1's spike (§11, P1.1),
  settled on a real Mac or a GitHub macOS runner before the code that depends on it is written.
- **[V Sn]**: verified by the phase 1 spike on GitHub-hosted runners, macOS 15.8.2 (`macos-15`)
  and macOS 26.7.2 (`macos-26`), both arm64. `Sn` is the run, listed with its URL in §14.1, where
  §14.2 quotes the output lines. Unless a mark says otherwise, both versions gave the same result.
  Each [A] the spike settled is now a [V Sn]. Where the spike disproved one, the text is corrected
  in place, and §14.3 lists the corrections.

## 1. Context

- v0.1.0 ships `lem_V_linux_{amd64,arm64}.tar.gz` only [V `scripts/release/package.sh:128-178`].
  `install.sh` refuses anything but Linux [V `install.sh:130-136`], and so does the Go tarball
  selection [V `internal/release/release.go:120-126`].
- The engine runs as two `systemd --user` units, `lem-tmux.service` (the tmux server) and
  `lem-engine.service` [V `internal/engine/resources/internal/tmux/units/`]. ADR-0004 §4.1.1 and
  §15 Q2 make `systemd --user` a hard requirement for terminals, with no fallback (T35).
- ADR-0005 §10 listed what macOS needs: "launchd agents, a runtime directory, an ADR-0004
  amendment, notarization (Q5)". Q5 priced notarization as the Apple Developer Program.
- The owner has corrected the last point: a binary that `curl | sh` fetches is not quarantined, so
  Gatekeeper and notarization never assess it, and on Apple silicon the Go linker's ad-hoc
  signature is enough to execute it. §3 checks this.

## 2. Decision (summary)

1. **Platform:** darwin/arm64, macOS 15 or later (§12 Q1). A per-user install under `HOME`, the
   same `~/.local/lib/lem` layout, and the same signed manifest. A new asset,
   `lem_V_darwin_arm64.tar.gz`.
2. **No Apple Developer account, no notarization** for the `curl | sh` path. The binary carries the
   Go linker's ad-hoc signature, which the release build already produces [X]. This holds only while
   nothing quarantines the file (§3.3). On a real Mac, `curl` quarantined nothing and the binary
   ran under launchd without a prompt [V S1].
3. **Supervisor: launchd.** Two LaunchAgents in `~/Library/LaunchAgents`, `gg.lem.tmux` and
   `gg.lem.engine`, bootstrapped into `gui/<uid>`. They stand where the two systemd units stand.
4. **Lifetime, honestly:** the engine and every shell run while the user is logged in to the GUI.
   That includes a locked screen and fast user switching. Logout stops them, and so does a reboot
   until someone logs in. There is no per-user equivalent of linger. A headless Mac mini needs
   automatic login, so FileVault must be off, or a person who logs in after each reboot (§6.3).
5. **Smallest change:** the installer already reaches the system only through the interfaces
   `Systemd`, `Host` and `Runner` [V `internal/install/deps.go:39-84`], and the tmux provider takes
   its systemd check and boot ID as functions [V `internal/engine/resources/internal/tmux/provider.go:55-60`].
   macOS gets a launchd implementation of `Systemd`, a darwin `Host`, and darwin defaults for
   those functions, chosen once in `cmd/lem` by build tag. Three engine paths read Linux-only
   sources and need a darwin implementation: the account lookup, the listener table and the boot ID
   (§4.1).
6. **It cross-compiles today:** `GOOS=darwin GOARCH=arm64 go build ./cmd/lem` succeeds, and so do
   `go build ./...`, `go vet` and `go test -c` [X]. The binary would still **not run usefully**:
   `lem engine run` exits at start, because its account lookup fails (§5).
7. **Tests:** the darwin code sits behind the existing seams and is unit-tested in the Linux
   container lanes, with canned `launchctl` output and fake sysctl readers. The Linux lanes also
   cross-compile and vet for darwin. One GitHub-hosted `macos-15` arm64 lane runs the lifecycle
   natively: install, enrol against a native control plane, a terminal, an app, update, rollback,
   uninstall. Its minutes are free on the public repository (§9). The spike confirmed that a hosted
   job can bootstrap LaunchAgents into the runner's GUI session [V S1], so the lane is feasible. A
   minimal version of it moves into phase 1 (P1.9).
8. **Apple `container`** is not a way to run the engine. An app running in one can be published like
   any local app, provided its port is published on `127.0.0.1` (§8).

## 3. Signing, quarantine and notarization

### 3.1 What the release build produces

The release flags [V `scripts/release/package.sh:119-120`] were run for darwin/arm64 in the go-test
image [X]:

- The Mach-O file has an `LC_CODE_SIGNATURE` load command. Its single CodeDirectory has flags
  `0x20002`, which means `adhoc` plus `linker-signed`, and the identifier `a.out`. The linker has
  signed darwin/arm64 output since Go 1.16, with no check of the host, so a cross-build from Linux
  is signed too. It hard-codes the identifier, which "has no significance in ad-hoc signing" [P1].
- Two builds were byte-identical (same SHA-256), so the signature does not break
  reproducibility (ADR-0005 §4.3).
- darwin/amd64 gets **no** signature from the same linker [X]. That is harmless on Intel, which runs
  unsigned code, and is one reason Intel support would be almost free (§12 Q2).

### 3.2 Why that suffices for `curl | sh`

- On Apple silicon "the operating system enforces that any executable must be signed before it's
  allowed to run … a simple ad-hoc signature is sufficient" [P2]. The same note says such binaries
  "cannot pass through Gatekeeper". That matters only if Gatekeeper looks (next point).
- Gatekeeper, including the notarization check, "usually only kicks in" for a quarantined file,
  meaning one with the `com.apple.quarantine` extended attribute [P3]. Quarantine is opt-in per
  app (`LSFileQuarantineEnabled`) [P4], and browsers opt in. In the words of Apple's developer
  support: "Most Unix-y tools don't quarantine their downloads, including curl and scp" [P3].
- Apple's `tar` (bsdtar) copies an archive's quarantine to every entry it extracts [P3]. In
  `install.sh` the tarball was written by `curl`, so it carries none and neither does `lem`.
- The binary then runs from a shell or from launchd with no Gatekeeper prompt. The
  manifest's minisign signature (ADR-0005 §5) is what authenticates it; Apple's signature never did.

### 3.3 Confidence, and what would change it

**Confidence: high** for the `curl | sh` path and for `lem update`, which fetches with Go's
`net/http` and quarantines nothing. Two facts are verified: the linker's signature [X] and Apple's
signing rule [P2]. The third, that Gatekeeper skips an unquarantined CLI binary, rested on Apple
developer-support statements [P3]. The spike confirmed it on macOS 15 and 26 (P1.1(a), §14.2)
[V S1, S2]:

- `curl` wrote no `com.apple.quarantine`, whether it saved the file itself (`-o`), wrote through
  `head -c` as `install.sh` does, or fetched over https from the Internet. `/usr/bin/tar` extracted
  the binary without one too.
- The Linux cross-build is byte-identical to a native build on the Mac (SHA-256 `31989ca6…` both
  times). `codesign -dvvv` shows `Identifier=a.out`, `flags=0x20002(adhoc,linker-signed)`,
  `Signature=adhoc`, `TeamIdentifier=not set`, and `codesign --verify --strict` passes.
  `spctl --assess --type execute` says `rejected`, as expected for ad-hoc code, and that verdict
  matters only for quarantined code: the binary ran from a shell and as a LaunchAgent with no
  prompt. `vtool` shows `minos 12.0`, below the macOS 15 floor.

One caveat for the CI lane: the runner image has SIP disabled, and on it even a copy given a
browser's quarantine attribute ran from a shell and from launchd (`spctl` rejected it). So the
runner cannot show the browser-download failure below. That case still rests on [P3].

It changes in these cases:

- **The user downloads a tarball in a browser** and runs `lem install --from DIR`. Extraction with
  Archive Utility, or with `tar` from a quarantined archive, propagates the attribute, and Gatekeeper
  then blocks the ad-hoc binary ("cannot be opened because the developer cannot be verified").
  The documented workaround is `xattr -d com.apple.quarantine`. The release notes and
  `lem install --from` say so on darwin. This path is rare, and nothing official serves it.
  Propagation is verified: `/usr/bin/tar` gave the extracted `lem` the archive's attribute
  (`0083;…;Safari;`) [V S1]. The block itself is not verified: the runner did not enforce it
  (above).
- **A `.pkg` or `.dmg`.** Both are browser downloads, so they are quarantined. Each then needs a
  Developer ID certificate, a hardened-runtime signature and notarization: the Apple Developer
  Program [P5]. Out of scope (YAGNI).
- **Homebrew.** A cask is quarantined. Homebrew 5.0 deprecated `--no-quarantine` and will disable
  casks that fail Gatekeeper [P20]. A formula (a bottle) is not quarantined: `brew install tmux`
  left none on `/opt/homebrew/Cellar/tmux/3.8/bin/tmux` [V S2]. Out of scope.
- **Apple tightens the rules** so that unquarantined ad-hoc code is refused (no announcement as of
  2026-11 [A]). The answer would then be Developer ID signing and notarization, the original Q5.
- **Privacy grants and identity.** With an ad-hoc signature, "the system can't tell that version
  N+1 … is the same as version N" [P11]. So any privacy grant to `lem` (TCC, Local Network) may be
  lost, or asked for again, on every update (§6.11). Background Items also attributes by team ID
  or bundle ID, which `lem` lacks [P13]. This is the cost of having no Apple account. It is a UX
  cost, not a security one, and §12 Q5 decides whether it is worth USD 99 a year. Measured
  [V S2]: Local Network privacy names the binary by its signing identifier, `a.out`, and keys it
  by executable UUID, which differs between two builds. Background Items lists it as `lem` (the
  executable's file name) with `Developer Name: (null)` (§6.11).

## 4. Inventory: every place that assumes Linux or systemd

Verdicts: **P** portable as is; **D** needs a darwin implementation; **N/A** not applicable on
darwin (the code path is not taken or is replaced by its launchd counterpart). Build tags: the only
platform-tagged files on the engine side are `cmd/lem/flush_{linux,other}.go` and the imported
`internal/engine/streamtype/shell_platform_*.go` (`unix` and `windows` tags, already portable).

*Amended 2026-12-10:* this inventory is the tree as read before the darwin build, and its
`file:line` cites are to that tree; the build moved much of it. The account lookup of §4.1's first
row, for one, is now `LookupAccount` in `tmux/platform_other.go` (getent, then `/etc/passwd`) and
`tmux/platform_darwin.go` (`id -P`). The code is the reference for where things are now.

### 4.1 Engine runtime (`lem engine run`, the providers)

| Where | Assumes | Verdict and darwin answer |
|---|---|---|
| `internal/engine/resources/internal/tmux/cwd.go:95-112`, `:117-118` | Account from `getent passwd`, falling back to `/etc/passwd`, 7 fields | **D, blocking.** macOS has no `getent`, and `/etc/passwd` holds only system accounts: users live in Directory Services. `resources.New` fails, so **`lem engine run` exits 1 at start** [V `internal/engine/resources/manager.go:196-200`, `:211-215`]. Darwin: `id -P <uid>` (a 10-field master.passwd line) or `dscl /Search -read`; `os/user.LookupId` works without cgo on darwin [V GOROOT `os/user/cgo_lookup_syscall.go:1`] but has no shell field. Recommended: `id -P <uid>`. Verified [V S1, S2]: `id -P 501` printed `runner:********:501:20::0:0:Anka:/Users/runner:/bin/bash`, 10 fields with home in field 9 and shell in field 10 (a second user's line had `/bin/zsh`); `getent` is absent and the user is not in `/etc/passwd`; `os/user.LookupId` in the `CGO_ENABLED=0` binary returned the name and home |
| `internal/engine/resources/internal/tmux/provider.go:103-113` (`SystemdUserRunning`), `:129-131` | A user manager: `$XDG_RUNTIME_DIR/systemd/private` | **D.** It exists so that a tmux server can never land in the engine's cgroup. The `-N` rule already guarantees that [V `runner.go:40-49`]. Darwin default: launchd is always the supervisor, so the check returns nil. Rename `Config.Systemd` to `Config.Supervisor`. ~~The reason string becomes "no supported supervisor"~~ **Implemented (P1.2) differently:** the reason string stays "systemd --user not running". On darwin the check never fails, so the string is only ever sent from Linux, whose wire output must not change |
| `provider.go:116-122` (`ReadBootID`) | `/proc/sys/kernel/random/boot_id` | **D.** `sysctl kern.bootsessionuuid` via `unix.Sysctl`. Verified [V S1, S2]: `unix.Sysctl("kern.bootsessionuuid")` returned the same UUID as `sysctl -n` (`0D2444FC-8BAB-4C97-B82E-60A3CDC37283` in S1), for a standard user too, and it was stable within the boot. That it changes at a reboot cannot be shown in a job (§14.4). An empty value only weakens "lost" detection, which already tolerates it [V `provider.go:276`] |
| `provider.go:93-99` (`DefaultSocket`) | `%t` = `$XDG_RUNTIME_DIR` | **D.** There is no `XDG_RUNTIME_DIR` on macOS. The socket path comes from the plist through `LEM_TMUX_SOCK` (§6.4). `manager.go:222-225` reads it |
| `units/lem-tmux.service`, `units/lem-engine.service` | systemd unit syntax | **N/A.** Replaced by two plist templates (§6.2) |
| `internal/engine/resources/internal/loopback/upstream.go:55-67`, `guard.go:83-86`, `:106-110`, `procnet.go:113-129`; `manager.go:171`, `:192` | Listener owner from `/proc/net/tcp{,6}` (ADR-0004 §4.2, a security control) | **D, blocking for apps.** Without `/proc/net/tcp` the resolver reports "listener table not readable", so **no app can be published** on darwin. Darwin: the `net.inet.tcp.pcblist_n` sysctl, which `netstat` reads without root. Its `xsocket_n` records carry `so_uid`. Verified [V S2]: an unprivileged process reads every TCP PCB with its owner, including other users' and root's (§6.6 has the layout and the evidence). It fills the same `Tables`, so `FindListener` and the guard are unchanged |
| `internal/engine/resources/manager.go:365-371` (`hostCapabilities`) | Linger is `/var/lib/systemd/linger/<user>` | **D (trivial).** On darwin `host.linger` is never set, which is the truth (§6.3). The provider name sent is `host`; the wire example says `systemd` [V `internal/protocol/wire/gen/main.go:377`] |
| `internal/engine/tlstrust/tlstrust.go:100`, `:113-140` (`ExportToSystemPool`) | Go reads `SSL_CERT_FILE` for the system pool | **D (documentation).** On darwin Go's system pool is the platform verifier and `SSL_CERT_FILE` is ignored [V GOROOT `crypto/x509/root_unix.go:1` excludes darwin; `root_darwin.go:129-131`]. Lem's own TLS clients still trust `ca.pem`, because the Go verifier falls back to added roots [V GOROOT `crypto/x509/verify.go:856-870`]. pion's `turns:` client does not. With a private CA on darwin, the user adds the CA to the login keychain; Lem prints the `security add-trusted-cert` command and never runs it (§6.10) |
| `cmd/lem/flush_other.go:16-24` | `tcflush` exists only for Linux | **D (small).** `flushInput` does nothing off Linux, so typed-ahead input could answer a prompt. Darwin: `unix.IoctlSetPointerInt(fd, unix.TIOCFLUSH, 1 /* FREAD */)`. `TIOCFLUSH` is in x/sys for darwin, `FREAD` is not [V x/sys v0.47.0 `zerrors_darwin_arm64.go:1505`] |
| `cmd/lem/engine.go:125` | `LEM_TMUX_BIN` from the unit | **P.** The plist sets it the same way |
| `cmd/lem/engine.go:72-94`, `:161-165` | Exit statuses 3 and 4 stop the restarts (`RestartPreventExitStatus`) | **D (supervisor).** launchd has no equivalent (§6.2). The checks already run before any network I/O, so a respawn is harmless. The plist's `ThrottleInterval` bounds it |
| `internal/engine/devstate/dir.go:42-53`, `resources/state/store.go:48`, `tlstrust.go:58` | XDG base directories | **P.** `~/.local/state/lem` and `~/.config/lem` work on macOS unchanged. The plist pins `XDG_*` unset (§6.4) |
| `internal/engine/streamtype/shell_platform_unix.go` (imported) | PTY via go-pty | **P.** Not on the terminal path, which is tmux. Untouched (patch ledger) |
| `cmd/lem/enroll.go:94-95` | `runtime.GOOS` as an OS hint | **P.** Sends `darwin`. The dashboard may want to display it as "macOS" (display only) |
| `cmd/lem/enroll.go:82` | Hint `systemctl --user enable --now lem-engine.service` | **D (text).** Darwin: "run lem install again" |
| `cmd/lem/main.go:26`, `:50`, `:52` | Help text: `--enable-linger`, `--disable-linger` | **D (text).** The flags are refused on darwin with the §6.3 explanation |

### 4.2 Installer, updater, uninstaller (`internal/install`, `cmd/lem/install.go`)

| Where | Assumes | Verdict and darwin answer |
|---|---|---|
| `internal/install/deps.go:39-68` (`Systemd`), `systemctl.go:29-243` (`cliSystemd`) | `systemctl --user`, `systemd-analyze`, `loginctl`, `systemd-run` | **D.** A `launchdSupervisor` implements the same interface (§6.1 has the mapping). The interface is systemd-shaped but sufficient. No rename is needed in phase 1 |
| `deps.go:79-84` (`Host`), `systemctl.go:246-266` (`ProcHost`) | `/proc/self/mountinfo`, `/proc/self/cgroup`, `/proc/<pid>/exe`, `/etc/os-release` | **D.** `darwinHost`: mounts from `getfsstat(2)` (`f_fstypename`); "inside Lem" from process ancestry via `kern.proc.pid` (`KinfoProc.Eproc.Ppid`) [V x/sys `syscall_darwin.go:502`, `ztypes_darwin_arm64.go:748`]; the executable from `kern.procargs2`; no OS release. Change two methods: `Mountinfo()` becomes `Mounts() []mount`, with the Linux parser moved into `ProcHost`; `SelfCgroup()` becomes `InsideLem() bool` (§6.1) |
| `cmd/lem/install.go:96`, `:98` | `install.NewSystemd`, `install.ProcHost{}` | **D.** The single seam: `supervisor_linux.go` and `supervisor_darwin.go` pick the implementations |
| `cmd/lem/install.go:67` (`envKeys`) | `XDG_RUNTIME_DIR` | **P.** It is absent on darwin and stays "" |
| `preflight.go:45-53` | `is-system-running`; `$XDG_RUNTIME_DIR/systemd/private` | **D.** Darwin: the user's `gui/<uid>` domain must exist. The test is the exit status of `launchctl print gui/<uid>`, with the output discarded because it is not API. `bootstrap gui/<uid>` works over SSH while the user is also logged in at the GUI [P7]. With no GUI login it refuses with §6.3's text. Verified [V S1, S2]: for the logged-in user, `launchctl print gui/501` exits 0, also over SSH (`managername` there is `Background`), and a job bootstrapped over SSH ran in the Aqua session. For a user who never logged in at the GUI, `launchctl print gui/502` exits **125** ("Domain does not support specified action"), as root and as that user, and `bootstrap gui/502` fails with 125. `user/502` does exist (`print` exits 0), so the test must name `gui/`, never `user/` |
| `preflight.go:54-60`, `:90-109` (`compareEnv`) | The shell and the user manager must agree on HOME and XDG | **D.** launchd gives LaunchAgents no `XDG_*` [V S1: `launchctl getenv XDG_STATE_HOME` prints nothing; a LaunchAgent's whole environment was `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `SSH_AUTH_SOCK`, `XPC_SERVICE_NAME`, `XPC_FLAGS`]. `Environment()` returns HOME plus `launchctl getenv` of those names, and the same comparison then refuses a shell that sets `XDG_STATE_HOME` or `XDG_CONFIG_HOME`. The hint changes: unset them for Lem |
| `preflight.go:113`, `:117-131`, `:149-195` | Network file systems by mountinfo type | **D.** The same check over `getfsstat`. Darwin types: `nfs`, `smbfs`, `afpfs`, `webdav`, `macfuse`, `osxfuse` [A; not in the spike, which had no network mount to look at] |
| `preflight.go:215-235` (`findTmux`) | tmux on `PATH` | **P.** On macOS tmux comes from Homebrew (`/opt/homebrew/bin`) or MacPorts (`/opt/local/bin`). `install.sh` adds both to the lookup `PATH` it passes (§6.9) |
| `preflight.go:238-262` (`packageHint`) | `/etc/os-release` package managers | **D (text).** "brew install tmux" |
| `preflight.go:284-303` (`insideLem`) | `/proc/self/cgroup` names the unit | **D.** Ancestry (above) reaches the PID of `gg.lem.tmux` or `gg.lem.engine` from `launchctl list` |
| `layout.go:63-73`, `:82-83` | Unit names `lem-{engine,tmux}.service`; `UnitDir` = `$XDG_CONFIG_HOME/systemd/user` | **D.** Per-OS names: `gg.lem.engine.plist`, `gg.lem.tmux.plist`; `UnitDir` = `~/Library/LaunchAgents`; new `RunDir` (§6.4) |
| `layout.go:111-131` (`createdDirs`) | — | **D (small).** Add `RunDir`. `~/Library/LaunchAgents` may already exist; if it does not, it is recorded as made here |
| `render.go:25-148` | Two placeholders in two systemd contexts, frozen at v0.1.0 | **D.** A separate plist renderer whose rules are frozen at the first darwin release (§6.2). The systemd rules stay untouched |
| `units.go:74-146` (`verifyUnits`, `removeVerifyRuntime`) | `systemd-analyze --user verify` in a private runtime dir | **D.** `plutil -lint` on both rendered plists, plus a structural check in Go (§6.2). No runtime directory |
| `units.go:163-209` (`placeUnits`) | Two units in `UnitDir`, `tmux.conf` in `ConfDir` | **P** with the per-OS names |
| `install.go:132`, `:144`, `:249-277` | `daemon-reload`, `enable --now`, `Show`, `/proc/<pid>/exe` | **D** through the interface (§6.6) |
| `install.go:282-310` (`lingerStep`), `uninstall.go:88`, `:123-131`, `record.go:44-46` | `loginctl enable-linger` and `disable-linger` | **N/A.** On darwin the step prints §6.3's text and changes nothing. `--enable-linger` is refused |
| `health.go:40-97` | `Show` fields `ActiveState`, `MainPID`, `NRestarts`, `ExecMainCode`/`Status`; `/proc/<pid>/exe` | **D.** From the `launchctl list` row (PID, last exit status) and `kern.procargs2`. NRestarts is not available; PID stability covers it (§6.7) |
| `update.go:260`, `:320-334`, `:388`, `:429-477`, `:564` | `Show`, `daemon-reload`, `restart`, `reset-failed`, `stop`, `start` | **D** through the interface. "Restart" with a changed plist means bootout plus bootstrap (§6.1) |
| `update.go:54`, `:111`; `uninstall.go:53`, `:302-320` (`reRun`) | `systemd-run --user --collect` so the command survives stopping tmux | **D.** Darwin: re-exec detached with `setsid`, output to a log file (§6.1) |
| `uninstall.go:108-121`, `:163` | `disable --now` both units; delete set includes `UnitDir/lem-*.service` | **D.** Bootout both jobs; the delete set names the two plists; the socket `RunDir/tmux.sock` is removed only if `lstat` says it is a socket |
| `status.go:31-63` (`Report`) | `/proc/<pid>/exe` | **D** through `Host.Exe` (§6.8) |
| `errors.go:25`, `:40` | Messages "no systemd user manager", "systemd refused the rendered units" | **D (text)** |
| `session.go`, `fsat.go`, `fetch.go`, `uninstall.go` (`unix.Openat`, `Fstatat`, `Renameat`, `Flock`, `O_NOFOLLOW`, …) | POSIX `*at` calls | **P.** They compile for darwin [X]. Verified on APFS [V S1, S2]: `openat(symlink, O_NOFOLLOW)` gives `ELOOP` (62), for a dangling link too, and `O_CREAT\|O_EXCL\|O_NOFOLLOW` on a dangling link gives `EEXIST`. **One difference from the assumption:** `O_DIRECTORY\|O_NOFOLLOW` on a symlink to a directory gives `ENOTDIR` (20), not `ELOOP`. `notFollowed` already maps both to `ErrNotOurs` [V `fsat.go:73`], but `notRegular` maps only `ELOOP` [V `fsat.go:119`]; it opens without `O_DIRECTORY`, where `ELOOP` holds, so nothing changes. A darwin test pins both errnos. `O_NOFOLLOW` checks only the last component, as on Linux (`O_NOFOLLOW_ANY` exists on darwin and checks them all). `fstatat(AT_SYMLINK_NOFOLLOW)`, `flock` on a directory fd and `renameat` behave as on Linux. APFS is case-insensitive by default (`fstatat("REALFILE")` found `realfile`); every fixed name the code computes is already distinct under case folding, and deletion still requires a recorded hash |

### 4.3 `install.sh`

| Where | Assumes | Verdict and darwin answer |
|---|---|---|
| `install.sh:130-136` | `uname -s` = Linux | **D.** Accept `Darwin` with `arm64`. Refuse `Darwin` with `x86_64` (§12 Q2), including Rosetta, where `sysctl -n sysctl.proc_translated` prints 1. Verified [V S1]: natively `uname -m` is `arm64` and the sysctl prints `0`; under `arch -x86_64` `uname -m` is `x86_64` and it prints `1`. `/bin/sh` is bash 3.2.57, so the script stays POSIX sh with no bash 4 features |
| `install.sh:171-182` (`pkg_hint`) | `/etc/os-release` | **D (text).** "brew install …" |
| `install.sh:199` | `sha256sum` | **P** on the macOS 15 floor: the base system ships `sha256sum` with GNU-compatible output [P10]. `need`'s package hint becomes darwin text. Verified on 15 and 26 [V S1]: `/sbin/sha256sum` prints `<hex>  <path>` like GNU, and `-c` prints `<path>: OK` |
| `install.sh:200-207` | `tar`, `gzip`, `od`, `dd`, `awk`, `grep`, `sed`, `head` | **P.** BSD versions. The script uses only POSIX options plus `head -c`, which BSD `head` has. `wc -c`'s padding is already stripped [V `install.sh:259`]. Verified [V S1]: every tool is in the base system; `head -c`, `od -An -v -tx1`, `cut -c`, `base64 -d` and `openssl base64 -d -A` (LibreSSL) give the expected bytes; `wc -c` pads with spaces, which the `tr -d ' '` removes. The signature-file checks of `install.sh`, copied unchanged into the spike, ran under `/bin/sh` with these tools |
| `install.sh:209-216` | `systemctl --user is-system-running` | **D.** `launchctl print "gui/$(id -u)" >/dev/null 2>&1`, with §6.3's message. Exit status 0 with a GUI login, 125 without one [V S1] |
| `install.sh:219-247` | OpenSSL ≥ 3.0, or `minisign` | **D.** `/usr/bin/openssl` on macOS is LibreSSL, and it cannot verify the release signature at all. Verified [V S1, S2] (§14.2): it is **LibreSSL 3.3.6** on both macOS 15.8.2 and 26.7.2. `dgst` has no BLAKE2b (it prints its usage, exit 1), `list` is not a command, `pkeyutl` has no `-rawin`, and `pkey` does not load the Ed25519 SubjectPublicKeyInfo ("unable to load Public Key"). It fails the "OpenSSL 3.0 or later" check, which is the right outcome. Homebrew's OpenSSL 3.5.9 (`openssl@3`) runs `install.sh`'s commands unchanged: "Signature Verified Successfully" for both signatures, and a refusal for a tampered manifest. `minisign` 0.12 from Homebrew verifies with `install.sh`'s exact flags (`-q -V -P`), exit 0 valid and 1 tampered, and its signatures are prehashed (`ED`) by default. On darwin the verifier is therefore `minisign`, or an OpenSSL 3 or later that is first on `PATH`. Do not assume Homebrew's `openssl` is 3 [V S3]. On `macos-15`, `/opt/homebrew/bin/openssl` was **1.1.1w**. The version check refuses it, and rightly: forced past the check, it computes BLAKE2b but fails at `pkeyutl: Option unknown option -rawin`. So `install.sh` falls through to `minisign` as designed. On `macos-26` it was **OpenSSL 4.1.0**, which the check accepts ("OpenSSL 4…" matches `[3-9]`) and which verifies with `install.sh`'s commands unchanged. tmux already requires Homebrew, so the prerequisite line is `brew install tmux minisign` |
| `install.sh:420` | `lem_${version}_linux_${goarch}.tar.gz` | **D.** `lem_${version}_${goos}_${goarch}.tar.gz` |

### 4.4 Release packaging and the manifest

| Where | Assumes | Verdict and darwin answer |
|---|---|---|
| `scripts/release/package.sh:84` (`GOOS=linux`), `:119-178` | Linux tarballs only | **D.** Add `lem_V_darwin_arm64.tar.gz`: the same build, `GOOS=darwin`, with the plist templates in `units/`. Licences: `mods` takes the darwin dependency set too (go-pty and creack/pty have darwin files; same modules) |
| `internal/release/release.go:43-44`, `:120-126` (`TarballName`, `ErrUnsupportedArch`) | `linux` in the name | **D.** `TarballName(v, goos, arch)`, accepting `darwin/arm64`. Callers: `cmd/lem/install.go:207`, `internal/install/session.go:44`, `releasetest.go:291` |
| `internal/release/archive.go:51-64` (allowlist, `requiredFiles`) | `units/lem-{agent,tmux}.service`, frozen at v0.1.0 | **D.** A per-GOOS allowlist. The darwin set (`lem`, `units/gg.lem.agent.plist`, `units/gg.lem.tmux.plist`, `units/tmux.conf`, the licence pattern) is frozen at the first darwin release. The Linux set is unchanged, so the v0.1.0 freeze holds |
| `internal/release/manifest.go` (grammar v1) | File names `^[a-z0-9][a-z0-9._-]{0,127}$` | **P.** `lem_0.2.0_darwin_arm64.tar.gz` fits. Older Linux updaters select their tarball by computed name and never touch the darwin line. **No manifest change**, so no `lem-release v2` |
| `internal/release/cmd/lem-release` (`-units`), R-13 | One `units/` directory | **D (small).** Templates per OS: `units/linux/`, `units/darwin/` in the tree, still `units/` in each tarball |
| `.github/workflows/release-verify.yml` (R-10) | Verifies on a Linux runner | **D.** Add a `macos-15` job: the shipped `install.sh` with the production key, bootstrap only |

### 4.5 Tests and harnesses

| Where | Assumes | Verdict |
|---|---|---|
| `internal/install/installtest/installtest.go:77-330` | A fake `Systemd` and `Host` with Linux semantics | **P** for shared logic. A second fake models launchd semantics (no reset-failed, bootout/bootstrap, no NRestarts) |
| `internal/install/internal_test.go:38` (`TestNoEnvironmentOrExecBelowMain`) | — | **P.** The darwin code must also keep environment and exec out of `internal/install` |
| `internal/engine/resources/internal/tmuxtest/tmuxtest.go:177-182` | `/proc/<pid>/cmdline` | **D (test only).** Runs only on a macOS lane, so it needs a `ps` variant there |
| `e2e/` (compose lanes), `e2e/userd`, `e2e/installer/entry.sh:70-77` | Docker, systemd as PID 1, `/proc/1/comm` | **N/A** on macOS. The macOS lane is native (§9.2), with its own guard |

## 5. Does it cross-compile today?

**Yes.** The run: the per-checkout go-test image (`docker/go.Dockerfile`, Go 1.25.14, same `go.sum`
as this tree), source fed as a `git archive` tar stream on stdin, `--network none`,
`GOPROXY=off`, `CGO_ENABLED=0`, no bind mount [X]:

| Command | Result |
|---|---|
| `GOOS=darwin GOARCH=arm64 go build ./cmd/lem` | exit 0 |
| `GOOS=darwin GOARCH=amd64 go build ./cmd/lem` | exit 0 |
| `GOOS=darwin GOARCH=arm64 go build ./...` (the control plane too) | exit 0 |
| `GOOS=darwin GOARCH=arm64 go vet ./cmd/lem/... ./internal/engine/... ./internal/install/... ./internal/release/...` | exit 0, no findings |
| `GOOS=darwin GOARCH=arm64 go test -c` for `cmd/lem`, `internal/install`, `tmux`, `loopback`, `devstate`, `host`, `streamtype`, `resources` | all compile |
| Release flags (`-trimpath -buildvcs=false -ldflags "-s -w -X …"`), built twice | identical SHA-256; ad-hoc, linker-signed (§3.1) |

Nothing fails at compile time, because every Linux dependency is a runtime read (`/proc`, `getent`)
or an exec (`systemctl`), not a syscall missing from darwin. The only build-tagged difference in
`cmd/lem` is `flush_linux.go` versus `flush_other.go` [X: `go list` per GOOS]. What would fail **at
run time** on a Mac:

1. `lem engine run` exits 1: "resources: no passwd entry for uid 501" (§4.1, the first row).
2. With that fixed: terminals report `unsupported` ("systemd --user not running") and apps report
   "listener table not readable". The engine would connect to the control plane and serve nothing.
3. `lem install` refuses at preflight: "no systemd user manager answers".
4. `install.sh` refuses: "Lem releases are for Linux only".

## 6. Design

### 6.1 Seams, and the launchd mapping of `Systemd`

There is an interface, and it is the right place. `internal/install` calls the system only through
`Systemd`, `Host`, `Runner`, `Prompter` and `Clock`, all injected [V `deps.go:35-98`,
`doc.go:16-22`]. `cmd/lem` builds them in one function [V `cmd/lem/install.go:81-107`]. The engine
side has `tmux.Config.Systemd`, `tmux.Config.BootID` [V `provider.go:55-60`],
`resources.Config.ProcRoot` and `TmuxSock` [V `manager.go:69-70`].

What is not behind an interface: the account lookup (a package function), the listener table (a
path, `ProcRoot`) and the `hostCapabilities` linger check. Each becomes a darwin file next to the
Linux one, `_darwin.go`/`_linux.go`, with no new interface.

The launchd implementation of `Systemd` (`internal/install/launchd.go`, all commands through the
injected `Runner`, labels from the unit names):

| Method | launchd | Notes |
|---|---|---|
| `IsSystemRunning` | exit status of `launchctl print gui/<uid>` (output discarded): 0 maps to "running", anything else to "offline" | The domain exists while the user is logged in at the GUI, whatever session the installer runs in [P6, P7]. Verified [V S1, S2]: exit 0 from the CI job and over SSH; **125** for a user with no GUI login (§4.2) |
| `Environment` | `HOME` from the account; `XDG_*` from `launchctl getenv NAME` | Feeds the unchanged `compareEnv` |
| `DaemonReload` | no-op | launchd reads a plist only at bootstrap |
| `EnableNow(u)` | if the label has no row in `launchctl list`: `launchctl bootstrap gui/<uid> <plist>`; if already loaded: nothing | Never restarts a loaded tmux job, which would end every terminal. `enable`/`disable` are not used: they write launchd's override database outside HOME, and presence of the plist is "enabled". The check is required, not an optimisation: bootstrapping a loaded label fails with exit **5** ("Input/output error") [V S1]. The loaded test is the exit status of `launchctl print gui/<uid>/<label>`: 0 when loaded, **113** when not [V S1] |
| `DisableNow(u)` | `launchctl bootout gui/<uid>/<label>` if loaded | The uninstaller then removes the plist |
| `Start(u)` | bootstrap if not loaded, else `launchctl kickstart gui/<uid>/<label>` | |
| `Stop(u)` | `launchctl bootout gui/<uid>/<label>` | SIGTERM, then SIGKILL after `ExitTimeOut` [P6]. **bootout does not wait** [V S1, S2]: it returned in 20-60 ms with the job's PID alive, its `launchctl list` row unchanged and `print` still succeeding. The job stayed loaded until its process exited: 3 s later for a job that handled SIGTERM in 3 s, and at 6 s, by SIGKILL, for one that ignored SIGTERM with `ExitTimeOut` 6. The row and the `print` result disappeared together with the process. `launchctl print` reported `exit timeout = 5` for a job without the key, so the default here is 5 s. The plists can set `ExitTimeOut` explicitly if the engine needs longer to shut down. So `Stop` polls the exit status of `launchctl print gui/<uid>/<label>` until it is 113, bounded by `ExitTimeOut` plus a margin. Bootout of a label that is not loaded exits **3** ("No such process"), which `Stop` treats as done. Kill scope: when the job's process exits, launchd kills the rest of its **process group**, children and `nohup` children included. A child that called `setsid`, or only `setpgid`, survived [V S1, S2] |
| `Restart(u)` | `Stop` then bootstrap | Always re-reads the plist. The engine plist changes on every update (§6.2), so `kickstart -k` would run the old one. The bootstrap must wait for `Stop`'s poll. Verified [V S3]: a bootstrap issued as soon as `bootout` returned, for a job that took 3 s to exit, failed with **5**. The same bootstrap after polling `print` until it exited 113 succeeded |
| `ResetFailed(u)` | no-op | launchd never gives up on a job; `ThrottleInterval` only spaces the spawns |
| `Show(u)` | the row for the label in `launchctl list` (no argument): three tab-separated columns, PID (`-` if none), last exit status (negative: the signal), label | `ActiveState`: a PID gives "active"; a row without a PID gives "activating"; no row gives "inactive". `MainPID` = PID. `NRestarts` = 0, always. `ExecMainCode`/`Status` come from the status column. `launchctl print` is "NOT API in any sense at all", and `list` is a "legacy" subcommand with no promised format either [P6]. The table form is the narrowest, and the parser fails closed on anything else (a header that changed, a non-numeric column), so the result is "unhealthy", never a guess. The lane catches a format change before a release. Verified [V S1, S2]: the header is exactly `PID\tStatus\tLabel\n`. Rows were `13000 0` running, `- 0` after exit 0, `- 3` after exit 3, and `- -9` after SIGKILL. A KeepAlive job that exits 3 shows `- 3` **between respawns** too (5 runs in 18 s with `ThrottleInterval` 5, never seen with a PID), so "row without PID" means "throttled or exited", and "activating" is the right reading. `launchctl list <label>` (the dictionary form) gives `LastExitStatus = 768`, the raw wait status, so it is not used. The table lists the user's `gui/<uid>` jobs from the CI job, from inside a LaunchAgent, and over SSH (485 rows each on 15, with the same `gg.lem` rows) |
| `Verify(dir, paths)` | `plutil -lint` on each, then Go checks (§6.2) | `dir` unused |
| `Linger` | `false, nil` | |
| `SetLinger` | error: not applicable (never called on darwin) | |
| `RunTransient(name, argv)` | **not launchd:** spawn `argv` with `Setsid`, stdin `/dev/null`, output to `~/.local/state/lem/<name>.log` (the engine's log directory), then return | A process in its own session gets no SIGHUP when tmux exits, and launchd kills no process tree that is not its job's. Verified [V S1, S2]: a process started with Go's `Setsid` from a shell inside a Lem-style tmux pane outlived `launchctl bootout` of the tmux job, and wrote its marker 6 s later. (A `nohup` child of the pane survived too. A plain `&` background job of the pane did not: it got the pane's SIGHUP.) `reRun`'s hint becomes `tail -f <log>` instead of `journalctl` |

`Host` gets two changes so the darwin implementation does not have to fake Linux text formats.
`Mountinfo() []byte` becomes `Mounts() ([]mount, error)`; `parseMountinfo` moves into `ProcHost`
unchanged. `SelfCgroup() []byte` becomes `InsideLem() bool`, with the cgroup parsing moving into
`ProcHost`. That is about 40 lines moved, and the existing tests keep passing against `ProcHost`'s
parsers. `Exe(pid)` on darwin reads `kern.procargs2`: an `argc` word, then the executable path as
passed to `execve`. §6.2 makes that path the versioned binary, so no resolution is needed.
Verified [V S1, S2]: for a LaunchAgent whose `ProgramArguments[0]` was `…/lem-spike/V1/probe`,
`unix.SysctlRaw("kern.procargs2", pid)` began `04 00 00 00` (argc 4) followed by
`/Users/runner/.local/lib/lem-spike/V1/probe\0`, padding NULs, then argv. For a job started
through a symlink, `…/current/probe`, the path read **`…/current/probe`**: launchd does not
resolve it, and neither does `ps -o comm`. So `@LEM_BIN@` = `V/lem` is required, not just
convenient: with `current/lem` the health check could not tell the old version from the new.
For another user's process, and for PID 1, the sysctl fails with `EINVAL`.

### 6.2 The two LaunchAgents and their templates

Labels: `gg.lem.tmux` and `gg.lem.engine` (reverse DNS of lem.gg; the engine's was `gg.lem.agent`
until v0.1.4, which ADR-0005 §6.9 retires). Files: `~/Library/LaunchAgents/gg.lem.{tmux,engine}.plist`.
Both are rendered from signed templates in the darwin tarball's `units/`, by the same "old binary
renders the new release's data" rule as ADR-0005 §8.1.

`units/gg.lem.tmux.plist` (template):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>gg.lem.tmux</string>
  <key>ProgramArguments</key>
  <array>
    <string>@TMUX_BIN@</string><string>-D</string>
    <string>-S</string><string>@TMUX_SOCK@</string>
    <string>-f</string><string>@TMUX_CONF@</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>LC_CTYPE</key><string>UTF-8</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict>
</plist>
```

`units/gg.lem.engine.plist` (template):

```xml
<dict>
  <key>Label</key><string>gg.lem.engine</string>
  <key>ProgramArguments</key>
  <array><string>@LEM_BIN@</string><string>engine</string><string>run</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>LEM_TMUX_BIN</key><string>@TMUX_BIN@</string>
    <key>LEM_TMUX_SOCK</key><string>@TMUX_SOCK@</string>
    <key>LEM_LOG_FILE</key><string>@ENGINE_LOG@</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Standard</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict>
```

The choices, mapped from the systemd units:

- **`Restart=on-failure`** becomes `KeepAlive` with `SuccessfulExit` false: a non-zero exit or a
  signal is respawned, exit 0 is not [P6]. Verified [V S1, S2]: an exit 3 was respawned (5 runs in
  18 s with `ThrottleInterval` 5), as was the tmux server after SIGKILL, 10.5 s later with the
  default throttle. `lem engine run` with no enrollment exited 1 under the engine template, and its
  row read `- 1`.
- **The start limit (S-05)** and **`RestartPreventExitStatus=3 4`** have no launchd equivalent
  [P6]. (`KeepAlive`'s keys are OR-ed [P6]; a `PathState` on the `revoked` marker could only add
  reasons to run, never remove one.) launchd respawns forever, at most once per `ThrottleInterval`
  (30 s here; the default is 10 s) [P6]. That is safe. A revoked engine and a newer-schema engine both exit before any network
  I/O or write [V `cmd/lem/engine.go:72-94`], so the respawn costs one log line per 30 s. The
  health check (§6.7) needs no start limit: it fails a crash-looping release when the PID keeps
  changing. §12 Q4 asks whether the engine should instead stop itself for good on revocation.
- **`Wants=`/`After=lem-tmux.service` without `PartOf=`**: launchd has no ordering between jobs,
  and none is needed. The engine tolerates an absent tmux server ("unavailable") and never starts
  one [V `provider.go:16-21`]. The two jobs are independent: bootout of the engine leaves tmux and
  every shell running (ADR-0004 T4).
- **`NoNewPrivileges=yes`** (engine only) has no launchd key. The engine never executes setuid
  programs; the residual is recorded in §13's ADR-0004 edit.
- **`RuntimeDirectory=`**: launchd creates no directories. The installer creates `RunDir` (§6.4).
- **`ProcessType`**: `Interactive` for the tmux server, so the user's shells and builds run
  without background throttling. `Standard` for the engine [P6]. launchd accepts the key and
  `print` shows `spawn type = interactive (4)` in place of `daemon (3)` [V S1]. Its effect on
  scheduling was not measured, and remains [A].
- **`LimitLoadToSessionType` `Aqua`**: the jobs load only into a GUI login session, which is what
  §6.3 promises. That is also launchd's default for `~/Library/LaunchAgents` [P7]. Verified
  [V S1, S2]: an `Aqua` plist bootstraps into `gui/<uid>` from the CI job and over SSH, and a plist
  without the key ran there as `LimitLoadToSessionType = Aqua` (`launchctl list <label>`).
  `Background` is refused there with exit 5.
- **Logs**: no `StandardOutPath` or `StandardErrorPath`, because launchd never rotates them [P6].
  The engine opens `LEM_LOG_FILE` itself as its first act and `dup2`s it onto fds 1 and 2, so Go
  panics land there too. It renames the file to `engine.log.1` past 8 MiB, at start and hourly. The
  tmux server writes nothing worth keeping.

**Placeholders, frozen at the first darwin release.** Each of `@LEM_BIN@`, `@TMUX_BIN@`,
`@TMUX_SOCK@`, `@TMUX_CONF@` and `@ENGINE_LOG@` may appear only as the **entire text content** of a
`<string>` element. It is rendered XML-escaped (`&`, `<`, `>`), and a value holding a control
character is refused. Any other `@NAME@`, a placeholder anywhere else, or one in `tmux.conf`,
refuses the template. This is the plist analogue of ADR-0005 §8.1. Verification before anything
switches: `plutil -lint`, then Go decodes each plist (`encoding/xml`, the plist DTD's subset) and
checks that `Label` is the expected one, that `ProgramArguments[0]` is an absolute path to an
existing executable, and that no `@…@` remains (R-13's darwin case).

**`@LEM_BIN@` is the versioned binary**, `~/.local/lib/lem/V/lem`, not `current/lem` as on Linux.
Every update re-renders and re-bootstraps the engine plist anyway (launchd re-reads only at
bootstrap). With the version in the plist, the running PID's `kern.procargs2` path names `V`
directly, and the health check needs no symlink resolution of another process's executable. The
spike showed that this is necessary: a job started through a symlink reports the symlink's path
(§6.1) [V S1]. The
`current` link still exists, for `~/.local/bin/lem` and for `lem status`.

### 6.3 Lifetime: what replaces linger

The honest answer: **nothing does, for a per-user install.**

- A LaunchAgent in `~/Library/LaunchAgents` loads when the user logs in to the GUI. LaunchAgents run
  "only while that user is logged in", and logout sends them SIGTERM [P7]. A locked screen, a
  sleeping display and fast user switching keep the session, so the engine and shells keep running.
- A logout or a reboot stops the engine and **ends every terminal**, which on Linux only happens
  without linger. A reboot means nothing runs until someone logs in again.
- Installing over SSH works while the user is also logged in at the GUI: `bootstrap gui/<uid>`
  works from SSH as long as that session exists [P7]. With no GUI login there is no `gui/<uid>`
  domain, and `install.sh` and `lem install` refuse with this text. The `user/<uid>` domain
  ("may exist independently of a logged-in user" [P6]) and `LimitLoadToSessionType` `Background`
  are not used: no source says when that domain exists after a reboot or a logout, and a design
  that runs only "sometimes" would be worse than a clear rule.
- **The only way to run with nobody logged in** is a LaunchDaemon in `/Library/LaunchDaemons` with a
  `UserName` key: root installs it, and its jobs run in the system domain [P6, P7]. That breaks
  ADR-0005 §6.6, which says the installer never calls sudo. It also gives shells no login keychain
  and no GUI session. Out of scope; §12 Q3.
- **A headless Mac mini**, honestly:
  - Turn on automatic login for the Lem user (System Settings > Users & Groups). macOS disables
    automatic login while FileVault is on [P8]. After a reboot the Mac then logs in, and the engine
    starts.
  - With FileVault on, the data volume stays locked after any reboot (a power cut, a macOS update)
    until a password unlocks it [P9]. LaunchAgents and LaunchDaemons live on that volume, so
    nothing of Lem runs. If the Mac is reachable only through Lem, someone must be present with a
    keyboard. On Apple silicon with **macOS 26 or later**, FileVault "can be unlocked over SSH
    after a restart if Remote Login is turned on" [P9]. That unlocks the disk, but no GUI login
    follows, so the engine still waits for one, unless automatic login is on. `sudo fdesetup
    authrestart` gets one planned reboot through [P9].
  - Sleep: a sleeping Mac is offline. The user sets "Prevent automatic sleeping when the display is
    off". Lem never runs `pmset`.
  - `lem install` on darwin prints a three-line summary of the above in place of the linger
    question. `hello.capabilities` never reports `host.linger`, so the dashboard's existing
    "stops at logout" notice shows (ADR-0004 §11).

### 6.4 Paths on macOS

| What | Linux | macOS |
|---|---|---|
| Versions, `current`, `previous`, `install.json`, `.lock`, `.staging-*` | `~/.local/lib/lem/` | same |
| `lem` on `PATH` | `~/.local/bin/lem` | same. Not on zsh's default `PATH`; the existing note says so and never edits profiles |
| Units | `$XDG_CONFIG_HOME/systemd/user/lem-{engine,tmux}.service` | `~/Library/LaunchAgents/gg.lem.{engine,tmux}.plist` |
| `tmux.conf`, `ca.pem` | `$XDG_CONFIG_HOME/lem/` | `~/.config/lem/` (XDG unset, §4.2) |
| Engine state | `$XDG_STATE_HOME/lem/` | `~/.local/state/lem/` |
| Engine log | journald | `~/.local/state/lem/engine.log` (+ `.1`), owned by the engine, kept by uninstall like the rest of the state directory |
| tmux socket | `%t/lem-tmux/tmux.sock` (tmpfs, `RuntimeDirectory=`) | `~/.local/lib/lem/run/tmux.sock`. `run/` is 0700, created and recorded by the installer. Not `$TMPDIR` or `/tmp`: macOS deletes files there that go unaccessed for days [A; a job cannot run for days, so the spike could not check this], which would cut Lem off from a live tmux server |

Socket path length: `sun_path` is 104 bytes on macOS [P22]. `/Users/<name>/.local/lib/lem/run/tmux.sock`
is 38 bytes plus the name. The installer refuses when the result exceeds 100 bytes. With a 122-byte
path, tmux 3.8 failed with "File name too long" [V S1]. After a reboot the stale socket file is
still there, and tmux replaces it when the server starts. Verified [V S1, S2] in three forms:
a graceful bootout of the tmux job **leaves the socket file behind**; after SIGKILL the file
stayed, `tmux -N ls` said "no server running", and the server launchd respawned served on the same
path; and a server bootstrapped over a dead socket file bound with `python3` took the path and
accepted `new-session`.

### 6.5 Terminals

**tmux under launchd.** It is the same provider and the same Lem-only `tmux.conf`, with `tmux -D` in
the foreground as the job's process. The engine's every command carries `-N` and `-S`
[V `runner.go:40-49`], so the engine still never starts a server. A different supervision, such as the
engine holding PTYs itself, is rejected: shells would die with every engine update, which ADR-0004 T4
forbids, and it is exactly the setsid fallback ADR-0004 §14 rejected.

Differences from Linux:

- **Environment.** The tmux job gets launchd's minimal environment (`PATH=/usr/bin:/bin:/usr/sbin:/sbin`,
  `HOME`, `USER`, `SHELL`, `TMPDIR`) [P6]. The shells are login shells, as on Linux
  (ADR-0004 §4.1.1). zsh's `/etc/zprofile` runs `path_helper`, and the user's `~/.zprofile` normally
  adds Homebrew (`brew shellenv`). `LC_CTYPE=UTF-8` is set in the plist; the user's locale comes
  from their profile. Verified [V S1, S2] with the §6.2 tmux template as written (tmux 3.8 from
  Homebrew): the server's environment was exactly launchd's (`PATH=/usr/bin:/bin:/usr/sbin:/sbin`,
  `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `SSH_AUTH_SOCK`, `XPC_*`) plus `LC_CTYPE=UTF-8`.
  A pane created as the engine creates one (`new-session -d -c $HOME -- <shell from id -P> -l`)
  had a real terminal (`tty` = `/dev/ttys000`, `TERM=tmux-256color`, `stty` working), and its
  login shell's profile put `/opt/homebrew/bin` (`brew`, `tmux`) on `PATH` and set
  `LANG`/`LC_ALL=en_US.UTF-8`. That is the runner's profile, so what a user gets depends on
  theirs, as on Linux. bash prints Apple's "The default interactive shell is now zsh" notice in
  the first pane of a bash user.
- **Account.** Login shell and home come from `id -P` (§4.1). `ResolveCwd`'s rules are unchanged.
- **Boot ID.** `kern.bootsessionuuid` (§4.1).
- **Privacy (TCC).** A shell in a Lem terminal is a descendant of the tmux job. Which process
  macOS holds "responsible" for its file access is decided by "various heuristics", and Apple says
  there is "basically no documentation for the TCC edge cases" [P11]. The answer is tmux, the
  job's executable, **at its versioned Cellar path**. Verified [V S2]: `launchctl procinfo` of a
  pane's `/bin/bash` gave `responsible path = /opt/homebrew/Cellar/tmux/3.8/bin/tmux`, the same
  as the server's. So a grant goes to that path. `brew upgrade tmux` changes both the path and
  the ad-hoc identity, and the grant will very likely be needed again. The job runs in a GUI login session, where Files and Folders prompts
  can appear; outside one, "the operation is denied by default" (EPERM) [P11]. Reading
  `~/Documents`, `~/Desktop`, `~/Downloads`, iCloud Drive or external volumes may therefore prompt
  on the Mac's screen, where the remote user cannot answer, or fail with "Operation not permitted".
  The user then grants tmux Full Disk Access in System Settings, as sshd needs it for remote users.
  A grant to an ad-hoc-signed binary does not survive a new version [P11], so a Homebrew upgrade of
  tmux may need it again. `lem install` prints this. Lem does not try to work around TCC.
  **What the spike could not show (P1.1(k) stays open):** whether a prompt appears or EPERM is
  returned. On the runner every protected folder (`~/Documents`, `~/Desktop`, `~/Downloads`,
  `~/Library/Mail`, `~/Library/Safari`) was readable from a bash pane and from a zsh pane. That
  is no evidence for users: the image has SIP disabled and pre-grants Full Disk Access to
  `/bin/bash` and others in the system `TCC.db` [V S1, S2]. The manual checklist (§9.2) covers it.
- **Inside Lem** (for `uninstall` and `update --restart-terminals`): by process ancestry (§6.1).

### 6.6 Apps

The loopback resolver and the dial-time guard are unchanged (ADR-0004 §4.2). Only the listener
table is new: `net.inet.tcp.pcblist_n` gives every TCP PCB with its local address, port, state and
`so_uid`. It fills `Tables{TCP, TCP6}` as `/proc/net/tcp{,6}` does, so `FindListener`, with its
precedence and ambiguity rules, carries over untouched. The struct layouts (`xinpcb_n`, `xsocket_n`,
`xtcpcb_n`) come from XNU's open-source headers. They are not formal API, so a layout check
(record lengths, `xig_len`) fails closed, as "listener check failed".

#### 6.6.1 The `pcblist_n` layout, as measured (P1.1(g))

Verified on macOS 15.8.2 and 26.7.2 [V S2]. Three corrections to revision 1 come first:

- **The structs are `#pragma pack(4)`.** XNU wraps them in `#pragma pack(4)` … `#pragma pack()`
  (`in_pcb.h`, `socketvar.h`, `tcp_var.h`), so 8-byte members are only 4-aligned. A reader that
  lays them out with natural alignment gets `sizeof(xinpcb_n)` 112 and `so_uid` at 68, and reads
  the PID where the UID is. Run S1 did exactly that: every UID came out wrong and the self-test
  failed. The record-length check below is what exposed it, so it is not optional.
- **They are not in the public SDK.** They sit under `#ifdef PRIVATE` in XNU's source. The
  macOS SDK in Xcode 16.4 defines none of `xsocket_n`, `xinpcb_n` or `xtcpcb_n` [V S1]. The
  offsets below are therefore Lem's own constants, checked against the kernel's output.
- **There is one list, not two.** `tcbinfo` holds IPv4 and IPv6 PCBs together. `inp_vflag`
  sorts them (below).

The buffer is an `xinpgen`, then one item per PCB, then a trailing `xinpgen`. Each item is six
records. Each record starts `{u32 len, u32 kind}`, and the reader advances by `len` rounded up to
8 (XNU's `ROUNDUP64`):

| Record | `kind` | `len` | Fields Lem reads (offset within the record) |
|---|---|---|---|
| `xinpgen` (header and trailer) | (none) | 24 | `xig_len` 0, `xig_count` 4, `xig_gen` 8 |
| `xinpcb_n` | `0x10` | 104 | `inp_fport` 16, `inp_lport` 18 (both big-endian), `inp_vflag` 44, foreign address 48, local address 64 (16 bytes; IPv4 is the last 4, at 76). `inp_flags` 36 (`IN6P_IPV6_V6ONLY` 0x8000) is not read: §15, "after the review of PR #309" |
| `xsocket_n` | `0x01` | 104 | `so_options` 20, `xso_protocol` 36, `xso_family` 40, **`so_uid` 64**, `so_last_pid` 68 |
| `xsockbuf_n` ×2 | `0x02`, `0x04` | 32 | (none) |
| `xsockstat_n` | `0x08` | 136 | (none) |
| `xtcpcb_n` | `0x20` | 204 (advanced as 208) | **`t_state` 36** (1 = `TCPS_LISTEN`) |

So an item is 616 bytes, and every item on both versions had that shape (`record shape x19: item=616
inpcb=104 socket=104 tcpcb=204`). clang on the runner, given the XNU definitions with the
`pack(4)`, gives the same sizes and offsets. So does gcc in a Linux container.

The raw item for a listener the probe opened on `127.0.0.1:49205` (uid 501, pid 18322), macOS
15.8.2, first 0xd0 of its 616 bytes [V S2]:

```
0000  68 00 00 00 10 00 00 00 a5 a3 c7 93 70 d5 53 7c   xi_len=104 xi_kind=0x10 (INPCB), xi_inpp (hash)
0010  00 00 c0 35 26 81 95 ae 33 28 79 c7 00 01 00 00   fport=0, lport=0xc035=49205 at 0x12
0020  00 00 00 00 40 00 80 00 00 00 00 00 01 40 00 00   inp_vflag=0x01 (INP_IPV4) at 0x2c
0030  00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00   foreign address (0.0.0.0)
0040  00 00 00 00 00 00 00 00 00 00 00 00 7f 00 00 01   local address: 127.0.0.1 at 0x4c
0050  00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
0060  00 00 00 00 10 00 00 00 68 00 00 00 01 00 00 00   xso_len=104 xso_kind=0x01 (SOCKET) at 0x68
0070  0a f3 38 0c 00 3d 7c d1 01 00 00 00 06 00 00 00   so_options=0x06 (ACCEPTCONN|REUSEADDR) at 0x7c
0080  00 00 00 01 a5 a3 c7 93 70 d5 53 7c 06 00 00 00   xso_protocol=6 (TCP) at 0x8c
0090  02 00 00 00 01 00 00 00 80 00 00 00 00 00 00 00   xso_family=2 (AF_INET) at 0x90
00a0  00 00 00 00 00 00 00 00 f5 01 00 00 92 47 00 00   so_uid=0x1f5=501 at 0xa8, so_last_pid=0x4792=18322
00b0  00 00 00 00 fb 12 00 00 00 00 00 00 00 00 00 00
00c0  00 09 00 00 01 00 00 00 00 00 00 00 00 00 00 00
```

A scan of the raw `xsocket_n` for the UID and PID, without using the offsets, found them at 64 and
68, and the port at 18 of `xinpcb_n`. macOS 26.7.2 gave the same bytes in the same places.

**Unprivileged and complete** [V S2]. `tcp_pcblist_n` is `CTLFLAG_RD` with no privilege check in
its handler (XNU `tcp_subr.c`). On the runner:

| Listener (owner) | Read by the runner user (admin) | Read by a standard, non-admin user | Read from a LaunchAgent |
|---|---|---|---|
| `127.0.0.1:47011` (uid 502) | `uid=502` | not tried | `FIND: OK uid=502` |
| `[::]:47012` (uid 502, dual-stack) | `vflag=0x3 uid=502` | not tried | not tried |
| `0.0.0.0:47013` (uid 502) | `vflag=0x1 uid=502` | not tried | not tried |
| `127.0.0.1:47014` (root) | `uid=0` | `uid=0` | not tried |
| `127.0.0.1:47015` (uid 501) | `uid=501` | `uid=501` | not tried |
| `[::1]:47016` (uid 502) | `vflag=0x2 uid=502` | not tried | not tried |

`netstat -anv -p tcp` showed the same sockets with the same PIDs (`tcp4`, `tcp6`, `tcp46`).

**Mapping into `Tables`.** `inp_vflag` `0x1` gives a `TCP` row whose address is the last 4 bytes
of the field. `0x2` gives a `TCP6` row. `0x3`, a dual-stack `[::]` socket, gives a `TCP6` row with
`::`. That is where Linux puts a dual-stack socket too, so `FindListener`'s third precedence level
(`tcp6` `::` serves `127.0.0.1`) applies unchanged. A row is LISTEN when `t_state` is 1 (every
listener also had `SO_ACCEPTCONN`). The UID is `so_uid`.

Three details the implementation (P1.3) found in the fixtures, which the parser and its tests pin:

- **`t_state` must be translated, not copied.** XNU's `TCPS_TIME_WAIT` is 10, and `/proc`'s
  `TCP_LISTEN` is `0x0A`, the value `FindListener` compares with. Both fixtures hold TIME_WAIT
  sockets of uid 501 on `127.0.0.1:49199-49203`. A copied state would make each a "listener", and
  one on the exact address would win the first precedence level over another user's `0.0.0.0`
  listener on the same port: a bypass. The parser maps 1 to LISTEN, 0-10 to "not LISTEN", and
  refuses anything else.
- **`inp_vflag` is one byte** (offset 44). The next byte is `inp_ip_ttl`, 64 (`0x40`) for kernel
  PCBs, so a 32-bit read gives `0x4001`. Only `0x1`, `0x2` and `0x3` are accepted, and `0`
  is skipped: a dead PCB. `get_pcblist_n` takes no socket lock, so it can copy a PCB whose state
  check passed just before a concurrent `in_pcbdetach` cleared its vflag. XNU's lookups never
  match it, and it gives no row; its records are checked as any item's. (A macOS CI runner listed
  one, which failed the whole table.) Any other value fails the table. This is the one value N3's
  rule (§15) lets through, because it is known, not tolerated.
- **`xso_family` is 0, 2 or 30, or the table fails.** In the 15.8.2 fixture, 6 `AF_INET6`
  sockets connected to IPv4 peers carry `inp_vflag` `0x1` (family 30), and the user-space items
  carry family 0. `inp_vflag` decides the table. The family decides only whether a row's
  `inp_vflag` can be trusted: an `AF_INET` socket's only (§15, "a foreign socket's `inp_vflag`").

The parser also requires what both fixtures show: every item's six records in the kernel's order
(`0x10, 0x01, 0x02, 0x04, 0x08, 0x20`), `xso_protocol` 6, and a trailing `xinpgen` that ends the
buffer exactly. A record of length 24 inside an item is not a trailer: the item is incomplete. The
header and trailer `xig_gen` agreed in both fixtures (326, 294) and are not compared: under churn
they differ, and the window is the one §4.2 already accepts.

**The parser fails closed** on any of these: `xig_len` ≠ 24; a record whose `len` differs from
the table for its `kind`; an unknown `kind`; a record that runs past the buffer; an incomplete item
(not all six kinds); no trailing `xinpgen`. Each makes the lookup "listener check failed", so the
app is unavailable, never unguarded. Two non-rules:

- `xig_count` is **not** the number of items. On macOS 26 in run S1 it said 39 while the buffer held
  37, because the kernel skips PCBs being torn down after counting them [V S1, XNU
  `in_pcblist.c:get_pcblist_n`]. The parser walks lengths and ignores the count.
- XNU may append Skywalk user-space flows in the same record format (`nstat_userland_list_snapshot`).
  **Correction (P1.3):** revision 2 said none appeared. The 26.7.2 fixture holds 13 such items,
  after the kernel's 21 and before the trailer: `xso_family` 0, `so_uid` 0, `inp_ip_ttl` 0, none
  LISTEN (12 ESTABLISHED, 1 TIME_WAIT on `192.168.64.10:62xxx`). They have the item shape and
  parse as ordinary rows. A user-space listener reported with uid 0 would be refused under any
  pin but 0, which the engine never has (T36).

**Stability** [V S2 for 15/26; XNU source for the rest]. The six struct definitions and their
`pack(4)` are textually identical in `xnu-10002.81.5` (macOS 14), `xnu-11215.1.10` (15.0),
`xnu-11417.140.69` (15.4 and later; the 15.8.2 runner's kernel is `xnu-11417.140.69.713.47`)
and `xnu-12377.121.6` (26, the newest tag published on 2026-11-30). Between 15 and 26,
`get_pcblist_n` changed only in unrelated logging. The 26.7.2 runner runs
`xnu-12377.161.15.701.48`, newer than any published source, and its items had the same lengths and
offsets as 15.8.2's. So the layout has been stable for at
least three major versions, but it is private, and nothing promises the next. The macOS lane's
`SECURE:` test, with the length check, is what catches a change before a release.

**Fixtures for the Linux lane.** Raw buffers captured with listeners of uid 502, 0 and 501 on
ports 47011-47016 are in `scripts/spike/fixtures/pcblist_n-macos-{15.8.2,26.7.2}.bin` on the
`spike/macos` branch (SHA-256 `274d6b52…` and `c0d561a2…`). P1.3 copies them into the loopback
package's `testdata/`. The spike's parser (`scripts/spike/probe/main.go`, `parse`) is a starting
point, not product code.

**This is a security control, so its test comes first.** `[secure]`/`SECURE:` on the macOS lane: a
second local user (created with `sudo sysadminctl` on the runner) listens on the app's port, and the
dial must be refused `foreign_listener`. The test is run before the darwin table reader exists, so
it is seen failing.

macOS 15's Local Network privacy covers broadcast-capable interfaces, so loopback is outside it
and app proxying is unaffected [P12; loopback inferred from the definition]. The spike supports
the inference without proving it: a LaunchAgent whose multicast Local Network privacy was blocking
connected without trouble to a listener on the Mac's own `en0` address [V S2]. It did not dial
`127.0.0.1` itself (§14.4).
It does apply to the engine's LAN connections, meaning WebRTC host candidates to a peer on the same
LAN. §6.11 covers that.

### 6.7 Install, update, rollback, uninstall: the mapping

**`lem install`** follows ADR-0005 §6.4 step by step:

1. Preflight: not root; the `gui/<uid>` domain exists; `compareEnv` with launchd's view;
   local file systems (`getfsstat`); tmux ≥ 3.2; the socket path fits; the name check.
2. Verify and stage: unchanged.
3. Render `V/units/` (plists) into scratch and verify them (`plutil -lint` plus the Go check).
4. Switch `current`; point `~/.local/bin/lem`; place the plists in `~/Library/LaunchAgents`, and
   `tmux.conf` and `ca.pem` in `~/.config/lem`; create `run/`.
5. `EnableNow(gg.lem.tmux)`, which bootstraps it if not loaded. macOS 13 and later shows "Background
   Items Added" the first time a plist appears, and lists the item under Login Items, where the user
   can turn it off [P13]. `lem install` says so before it starts.
6. Enrol: unchanged.
7. `EnableNow(gg.lem.engine)` and the health check.
8. The linger step: the §6.3 text, no question.

**Health** (ADR-0005 §8.4), within 60 s:

- the `launchctl list` row for `gg.lem.engine` shows a PID, and `kern.procargs2` of that PID is `V/lem`;
- the PID is unchanged for 20 s (this replaces `NRestarts`: a respawn is a new PID);
- if the old engine was connected, the new one is connected, by `status.json`'s `pid` equal to
  that PID. That rule is unchanged.

A revoked exit is last exit status 3 with no PID: reported, not rolled back. "Failed and not
restarting" does not exist under launchd. A crash loop is caught by PID churn and fails at 60 s.
The spike showed what a crash loop looks like [V S1]: the row reads `- <status>` for most of each
`ThrottleInterval` and carries a PID only while a run is alive. So the check sees mostly "no PID",
which already fails it. Status 3 means "revoked" only when the engine's own `status.json` or log
says so: a crash-looping release that happened to exit 3 would look the same in the row.

**`lem update`**: the same sequence. "Rename the rendered units into place and daemon-reload; restart
`lem-engine.service`" becomes "place `gg.lem.engine.plist` (with `V/lem`); bootout `gg.lem.engine`;
bootstrap it". A changed tmux plist or `tmux.conf` is placed and **not** loaded: launchd uses it at
the next login, or at once with `--restart-terminals` (bootout and bootstrap `gg.lem.tmux`, which
ends every terminal, after the same `yes`). That matches §8.5's "terminal server restart pending".

**Rollback** (ADR-0005 §8.4): (1) bootout `gg.lem.engine`; (2) the floor, read from disk; (3) mark V
failed and switch `current` back; (4) re-render the **previous** version's plist template, which
names `previous/lem`'s real path; (5) bootstrap and health-check. `reset-failed` is not needed.

**Uninstall** (ADR-0005 §6.8): bootout both jobs (the confirmation says it ends every terminal); then
the computed delete set, with the two plist names in `~/Library/LaunchAgents` (only if "ours" by
recorded hash), `run/tmux.sock` only if it is a socket, and `run/` if empty and recorded. Revision 1
assumed the Login Items entry disappears with the plist [P13]. **Not observed:** 3 s after a bootout
and `rm` of the plist, `sfltool dumpbtm` still listed the entry, unchanged [V S2]. Whether it goes
at the next login or the next BTM scan is unverified (manual checklist). Uninstall does not touch
BTM: `sfltool resetbtm` is root-only and resets every app's items. Inside a Lem terminal it re-runs
detached (§6.1).
The state directory is kept; `--purge-state` renames it, as on Linux.

### 6.8 `lem status`

It reads what it reads on Linux: `install.json`, `current`/`previous`, the enrollment, `status.json`.
On darwin it adds:

- the `launchctl list` rows for both labels: loaded or not, PID, last exit status (read only);
- `Host.Exe` (§6.1) for the interrupted-update check [V `status.go:57-61`];
- one line: "runs while you are logged in to this Mac (macOS has no linger)";
- where the engine log is (`~/.local/state/lem/engine.log`).

### 6.9 `install.sh` on darwin

- Accept `Darwin`/`arm64`. Refuse Rosetta and `x86_64` (§12 Q2).
- Tools: `sha256sum` is in the base system on macOS 15. The verifier is `minisign`, or an OpenSSL
  ≥ 3.0 that is first on `PATH`. LibreSSL fails the existing version check, and the message names
  `brew install minisign`.
- The user-manager check becomes the exit status of `launchctl print "gui/$(id -u)"`.
- Before handing over, it prepends `/opt/homebrew/bin:/opt/local/bin` to the `PATH` that `lem install`
  sees, so preflight finds Homebrew's or MacPorts' tmux. Preflight resolves tmux to one absolute
  path, as on Linux.
- The tarball name is computed from `goos` and `goarch`.

Everything else is unchanged: staging under `~/.local/lib/lem`, the marker, bounded downloads, the
`pkeyutl`/`minisign` verdict rules. The bootstrap harness's cases (`e2e/installer/cases.sh`) gain a
darwin variant run on the macOS lane.

### 6.10 TLS with a private CA

Lem's own connections trust `~/.config/lem/ca.pem` on darwin as on Linux [V GOROOT
`crypto/x509/verify.go:862-870`]. pion's `turns:` client does not, because the
`SSL_CERT_FILE` trick (ADR-0006 §3.6) does nothing on darwin (§4.1). On darwin,
`lem install --ca-file` therefore also prints
`security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db ca.pem`. The
user runs it and macOS asks for their password; Lem never runs it. Hosted Lem uses a public CA and
is unaffected.

### 6.11 macOS notices the user will see

- **Background Items Added** (macOS 13 and later), once per plist, and a Login Items toggle. If the
  user turns it off, launchd stops loading the job: `lem status` shows "not loaded" and says where
  the toggle is [P13]. **Measured on macOS 26 (owner's checks 2026-12-01, F7):** the toggle unloads
  the job and marks its BTM entry `disallowed`, and `launchctl print-disabled` shows nothing; a
  `bootstrap` of the plist still succeeds and runs the engine while Settings shows it off. Lem
  respects the toggle: "plist in `~/Library/LaunchAgents`, job not loaded, and no marker of a revoked engine that booted
  itself out (F9)" is "off in Login Items",
  and `lem update`, `--rollback`, a resumed operation and `lem install` over an install switch the
  version and re-render the plist but neither start nor health-check the engine, and say how to turn
  it back on (implementation notes, F7). Items are attributed by team ID or bundle ID, and `lem` has neither.
  Measured [V S1, S2] with `sudo sfltool dumpbtm`, one entry per plist:
  `Name: lem` (the executable's file name, **not** "a.out"), `Developer Name: (null)`,
  `Type: legacy agent (0x10008)`, `Disposition: [enabled, allowed, visible, notified]`,
  `Identifier: 8.<label>`, the plist's URL and `Executable Path`. A plist registers on its first
  bootstrap attempt, even one that fails. An update-like change (same label, a new executable path
  and a new cdhash, bootout and bootstrap) **kept the one entry**: same UUID, `Generation: 1`, and
  the old `Executable Path`. So an update adds no item and, as far as BTM records show, no new
  notification. Whether the GUI shows an alert again could not be seen. The Login Items pane will
  read "lem", so re-signing for the pane's sake is not needed. Local Network privacy does see
  "a.out" (next point), and that is now Q9's question.
- **Local Network** (macOS 15 and later). The exemption for launchd daemons "doesn't apply to
  launchd agents"; CLI tools run from Terminal or SSH are allowed automatically [P12]. In scope are
  all multicast and `.local` traffic, and unicast to addresses on the LAN. Routed Internet
  traffic is out of scope [P12]. So the engine's WebRTC host candidates toward a peer on the same
  LAN, and any mDNS, may raise an alert attributed to `lem`, be denied while the alert is pending,
  or never be offered [P12, P18 #10924]. Denied, ICE falls back to server-reflexive or TURN
  candidates, which go over the Internet. That is degraded, not broken. Apple tracks the grant by
  code signature and executable UUID and calls ad-hoc signing unreliable for it [P12], so the
  question may come back after every update. Measured (P1.1(l)) [V S2, macOS 15 and 26]:
  - **It applies to a LaunchAgent, and blocks.** A multicast send to `224.0.0.251:5353` from the
    probe as a LaunchAgent failed with `EPIPE` (Go's error for the blocked socket), on every try.
    The same binary over SSH succeeded, as TN3179 says it should. `nehelper` logged
    `Got local network blocked notification: pid: …, uuid: 75F004A3-…, bundle_id: (null)`, then
    `LocalNetwork: found bundle id a.out by PID`. Once it logged
    `Local network preference not yet set, prompting for … (a.out)`.
  - **The identity is the executable UUID, and the name is the signing identifier.** Two builds
    (different cdhash) got different UUIDs (`75F004A3-…` and `42FBF7B8-…`), and both were
    named `a.out`. So each Lem update is a new Local Network identity, and the alert would name
    every Go-built ad-hoc binary "a.out". Re-signing with the identifier `gg.lem.lem` would fix the
    name but not the per-update identity (the UUID changes with the code), so the question may
    come back after every update either way.
  - **Unicast to the Mac's own LAN address was unaffected**, from the engine too. Unicast to
    another LAN host could not be judged: the runner's only neighbour, the vmnet gateway, timed
    out on TCP from SSH as well, where Local Network privacy does not apply.
  - **The CI job itself is subject to it.** Its responsible process is GitHub's
    `hosted-compute-agent`, not Terminal or sshd, so multicast from the job's shell was blocked
    too. Any LAN behaviour the macOS lane needs has to run over SSH to localhost, or be left to
    the manual checklist.

  Consequence for Lem: Lem sets no mDNS mode (no `MulticastDNS` in `internal/` or `cmd/`), so
  pion's default applies, which resolves a browser's `.local` mDNS host candidates by multicast
  [A: pion's default, not re-read for this revision]. That is blocked until the user allows
  the alert. So LAN-direct ICE paths degrade to
  server-reflexive or TURN. That is the degraded-not-broken outcome already stated, now
  observed. `lem install` says so on darwin, and the docs show where the Local Network toggle is.
- **Files and Folders / Full Disk Access** for tmux (§6.5).

## 7. What does not change

The wire protocol; the control plane; enrollment, identity and the state-directory formats; the
manifest grammar; the key; the downgrade rule; the format rule and rollback floor; the archive rules
apart from the per-OS file names; the dashboard, apart from showing "macOS" for `darwin`.

## 8. Apple's `container` runtime

**What it is** [P14, P15]: Apple's open-source (Apache-2.0) tool, first released at WWDC 2025 (1.0.0
on 2026-06-09, 1.7.1 on 2026-11-06). It runs each Linux container in its own lightweight VM on
Virtualization.framework, on Apple silicon, and is supported only on macOS 26 or later. Its services
are per-user LaunchAgents in `gui/<uid>`; the in-VM init is `vminitd`.

**(a) Can a native macOS engine publish an app running in such a container like any localhost app?
Yes, with one condition.**

- `container run -p 127.0.0.1:8080:80 …` publishes the port on the host's loopback (since 0.3.0)
  [P15]. The host-side socket is held by the per-container helper `container-runtime-linux`, which
  runs as the user under the user's `container-apiserver` LaunchAgent [P15].
- So the listener's UID is the user's, and Lem's loopback guard admits it under the default pin, like
  any app the user runs. The engine cannot tell, and does not need to.
- **The condition:** `-p 8080:80` with no host address binds `0.0.0.0` [P15]. Lem would still publish
  it, because a wildcard listener on the port matches `FindListener`'s second precedence level, but
  the app is then also exposed on the LAN. The docs say to pass `127.0.0.1:`.
- The container's own address (vmnet, `192.168.64.x`) is not loopback, and Lem's `loopback`
  upstream refuses anything but `127.0.0.1` and `::1` (ADR-0004 §4.2). It is not a way in.

**(b) Is running the Linux engine inside one a sensible shortcut? No.**

- A normal container's PID 1 is the user's command; systemd as PID 1 is unsupported [P16]. The
  newer `container machine` mode runs an image's own init, systemd included, but it is documented as
  privileged: all capabilities, `$HOME` mounted read-write, passwordless sudo [P15]. Whether
  `systemd --user` and logind work there is unverified.
- Even working, it publishes the wrong machine. Terminals would be shells in a Linux VM, not on the
  Mac; apps on the Mac's loopback are not the VM's loopback. The identity would belong to a VM that
  lives only while the user's LaunchAgents do, so the lifetime is no better than §6.3's.
- It needs macOS 26, and cannot run on GitHub's macOS runners, which have no nested virtualization
  [P17]. So it would not even be a cheaper CI path.

Verdict: it matters to the docs ("publishing an app from Apple `container`: use `-p 127.0.0.1:…`")
and to nothing else in this design.

## 9. Testing

### 9.1 In the existing Linux container lanes (`scripts/go-test.sh`)

- **Cross-compile and vet for darwin:** `GOOS=darwin GOARCH=arm64 go build ./cmd/lem`, `go vet` and
  `go test -c` on the engine and installer packages (§5). This takes seconds and stops Linux-only code
  from creeping back.
- **Unit tests of the darwin logic, built for linux:** the parsers and the mappings go in files
  without a build tag (`launchd.go`, `plist_render.go`, `pcblist.go`, `passwd_bsd.go`). Only the
  thin readers that call sysctls or exec go in `_darwin.go` files. So the Linux lane tests:
  - `launchdSupervisor` against canned `launchctl list`/`print`/`getenv` output and exit
    codes, with a fake `Runner`: every method of the table in §6.1, including "EnableNow on a loaded
    tmux job does nothing" (it ends terminals otherwise);
  - the plist renderer: each placeholder context, escaping, refusal of every misplaced token, and
    R-13's darwin case over the real templates;
  - `parsePcblist` over recorded `pcblist_n` buffers (captured by the spike on macOS 15.8.2 and
    26.7.2, with listeners of uid 502, 0 and 501 on ports 47011-47016, §6.6.1) and over
    truncated or mis-sized buffers, which must fail closed; then `FindListener` unchanged;
  - `id -P` parsing; `kern.procargs2` parsing over a recorded buffer;
  - the installer flows (`install`, `update`, `rollback`, `uninstall`) over a **launchd-semantics fake**
    in `installtest`: no reset-failed, bootout/bootstrap re-reads the plist, no `NRestarts`, respawn
    after `ThrottleInterval`, exit 3 respawned;
  - `TestNoEnvironmentOrExecBelowMain` covers the new files.
- **Not testable on Linux:** that launchd behaves as §6.1 assumes; the sysctls exist and read as
  assumed; TCC, Local Network, Background Items; tmux under launchd. Those need a Mac.

### 9.2 On a real macOS runner

**Runner:** GitHub-hosted `macos-15` arm64 (M1, 3 vCPU, 7 GB, 14 GB SSD) [P17]. (`macos-14` is
retired; `macos-26` is the alternative and becomes `macos-latest`.) The image logs the runner user in
to an Aqua session automatically, and sudo needs no password [P17, P18]. Whether a job's processes
can `launchctl bootstrap gui/$(id -u)` was not documented. **The spike settled it: they can**
[V S1, S2, S3, on `macos-15` and `macos-26`]. The job's shell runs as `runner` (uid 501) inside
the GUI login session: `launchctl managername` prints `Aqua`, the console owner is `runner`, and
`launchctl procinfo` of the job's shell shows audit session 100002, the same as `gui/501`'s
`asid`. Its ancestry is `launchd` → `/opt/hca/start_hca.sh` → `/opt/hca/hosted-compute-agent` →
the step's shell. `launchctl bootstrap gui/501 <plist>` exits 0, the job runs, and its
`launchctl print` shows `domain = gui/501 [100002]` and `type = LaunchAgent`. That held for a plain
plist, for the §6.2 templates (`LimitLoadToSessionType` `Aqua`, `ProcessType` `Interactive`), and
for a plist bootstrapped over SSH to localhost (Remote Login is on in the image). This is a
property of GitHub's current image (an Anka VM with autologin), not a documented promise, so the
lane's first step checks `launchctl print gui/$(id -u)` and fails loudly if it ever stops being
true. Homebrew is preinstalled. The spike `brew install`ed tmux 3.8 and minisign 0.12. The lane
pins versions.

Facts about the image that the lane must allow for [V S1, S2]: **SIP is disabled**; Gatekeeper
assessments are enabled but did not block a quarantined ad-hoc binary; the system `TCC.db`
pre-grants Full Disk Access to `/bin/bash`, Terminal and others; the job's responsible process
for Local Network privacy is `hosted-compute-agent`, so LAN traffic from the job is blocked
(§6.11); and `/opt/homebrew/bin/openssl` is 1.1.1w on `macos-15` and 4.1.0 on `macos-26`.

**Cost:** standard runners are free on public repositories, and `lem-app/lem` is public [P19].
Private, it would be about USD 0.062 per minute, roughly ten times Linux [P19]. Concurrency is 5 macOS
jobs on Free/Pro/Team [P19]. A 15-minute lane per merge to the trunk is affordable either way.
Recommended: run it on pushes to the trunk and on PRs that touch darwin files, not on every PR.

**Containment (ADR-0005 §11.1 for macOS).** There is no container, so the guard is an entry script
(`e2e/macos/entry.sh`) that refuses unless all of these hold:

- `RUNNER_ENVIRONMENT=github-hosted` and `GITHUB_ACTIONS=true`;
- a root-owned marker `/etc/lem-installer-test`, written by the job's first step with
  `kern.bootsessionuuid` and `GITHUB_RUN_ID`, both matching;
- `sw_vers` reports macOS.

**ADR-0005 §11.1 point 2 cannot hold as written.** A throwaway user created with `sysadminctl` has
no GUI login, so it has no `gui/<uid>` domain and could test nothing real (verified: `print` and
`bootstrap` on `gui/502` exit 125 [V S1]). Such a user is still the right **listener** for the
`SECURE:` test: run S2 listened as uid 502 with `sudo -u` and read the owner back as 502. The lane therefore runs
the installer **as the runner user**, in a VM that is destroyed after the job. §12 Q6 asks the owner
to accept that. Developer Macs never run this lane: the guard refuses there, and nothing in the
repository asks a developer to run installers on their own Mac.

**Minimum lifecycle lane** (`.github/workflows/macos.yml`):

1. Build in the job: test-key releases V1 and V2 of the darwin tarball (`-tags lem_testkeys`,
   R-11); `lem-control`, `fakeoidc` and the probe for darwin. All are native: there is no Docker
   on the runner.
2. Start the control plane and the fake IdP on `127.0.0.1` with a test CA. Put the CA in the System
   keychain (`sudo security add-trusted-cert`, on a disposable VM) and in `--ca-file`.
3. `install.sh` (V1) from a local https server, then `lem install --cp https://127.0.0.1:…
   --expect-issuer … --expect-account …`, using the probe's API enrollment.
4. The probe, against that one machine: create a terminal, attach, echo a marker; create an app
   over `e2e/testapp` and fetch through it; `SECURE:` the foreign listener of a second user (§6.6).
5. `lem update --from V2`: the terminal survives (T4) and the health check passes. Then
   `lem update --rollback` to V1, health-checked.
6. A planted bad release (V3 exits at once): the update is rolled back automatically.
7. `lem uninstall --yes`: both jobs gone, nothing left in `~/Library/LaunchAgents` or
   `~/.local/lib/lem` but what the record says is the user's; the state directory is kept.
8. Upload logs: `engine.log`, `launchctl list`, `log show --predicate 'subsystem == "com.apple.xpc.launchd"' --last 15m`.

Not covered by the lane: logout and reboot (not possible in a job); TCC prompts (the runner image
pre-grants Full Disk Access to `/bin/bash` and has SIP off [V S1], so it shows nothing about
users' Macs); the Gatekeeper block of a quarantined binary (not enforced on the runner [V S1]);
the Local Network prompt and its answer; and what Login Items shows after a logout. Those are a
manual checklist run once per macOS major version on a real Mac: `docs/macos/manual-checks.md`,
its results recorded in `0008-implementation-notes.md`.

## 10. Risks

- **launchd semantics are less documented than systemd's.** The spike measured bootout's synchrony
  (it has none), the `list` format, the exit statuses and the gui domain from a CI job (§14). What
  remains is that none of it is promised: `list` is "legacy" and the exit statuses are undocumented.
  The parser fails closed, and the lane runs on every change to darwin code.
- **The CI lane rests on an image property.** The job runs inside the runner's autologin Aqua
  session [V S1]. GitHub does not document this. If an image update breaks it, the lane's first
  step fails loudly and the darwin release is blocked until it is fixed.
- **`pcblist_n` is not formal API.** A macOS release could change it. It has not changed from
  macOS 14 to 26 (§6.6.1). The guard then fails closed (apps unavailable, not unguarded), and the
  lane catches it before a release. Revision 1 understated one part of the risk: the structs are
  private (`#ifdef PRIVATE`, absent from the SDK) and `pack(4)`, so a natural-alignment reading is
  silently wrong. The record-length check is what makes that fail closed instead.
- **TCC and Local Network** could make terminals or LAN connections worse than "degraded". Local
  Network is now measured: it blocks the engine's multicast until the user answers, and each update
  is a new identity, so the alert may come back (§6.11). That is degraded, not broken, and accepted
  under the owner's decision against Developer ID signing. TCC could not be measured on the runner
  (§6.5), and stays a manual-checklist risk.
- **No linger:** a Mac reachable only through Lem is one reboot away from unreachable. The installer
  says so up front.

## 11. Phases and sizes

Sizes in engineer-days for one implementer who knows this codebase. S ≤ 1, M 2-4, L 5-10.

**Phase 1: the smallest useful thing.** The engine runs under launchd, enrols, serves an app and a
terminal, and is installed by `install.sh`. Revision 1 estimated about 15-20 days. Revision 2
(below the original table) puts the remainder after the spike at about 15-20 days.

Revision 1's table, kept for the record (P1.1 is done, §14):

| # | Task | Size |
|---|---|---|
| P1.1 | **Spike on a `macos-15` runner** (a throwaway workflow, no product code) settling the [A]s: (a) `bootstrap gui/$(id -u)` from a job, no quarantine on curl-fetched files; (b) `launchctl print gui/<uid>` exit status with and without a GUI login; (c) LibreSSL's version and verdict, `sha256sum` output; (d) bootout synchrony and kill scope, setsid survival; (e) `id -P <uid>` output; (f) `kern.bootsessionuuid`; (g) `pcblist_n` layout, with a recorded buffer for tests; (h) `O_NOFOLLOW` errno; (i) `kern.procargs2` path; (j) tmux replacing a stale socket; (k) TCC behaviour for a shell under the tmux job; (l) Local Network behaviour for a LaunchAgent, and across a binary change; (m) what Login Items shows for the ad-hoc binary; (n) the `launchctl list` table format | M |
| P1.2 | Engine: `LookupAccount` (darwin), `ReadBootID`, `Supervisor` check, `LEM_TMUX_SOCK`, `hostCapabilities`, `flushInput`, log file with `dup2` and rotation | M |
| P1.3 | Engine: `pcblist_n` listener table, failing-first `SECURE:` test (§6.6) | M |
| P1.4 | Installer: `launchdSupervisor`, `darwinHost`, the `Host` method changes, per-OS layout and names, `run/`, `cmd/lem` seam by build tag | L |
| P1.5 | Plist templates, renderer, verifier, R-13 darwin case; per-GOOS allowlist; `TarballName(goos, arch)` | M |
| P1.6 | `install.sh` darwin path and its cases; `package.sh` darwin tarball, licences | M |
| P1.7 | Linux lane: darwin cross-compile, vet, `go test -c` in `scripts/go-test.sh` | S |
| P1.8 | Docs: README prerequisites (`brew install tmux minisign`), §6.3's lifetime text, Apple `container` note | S |

**Revised phase 1 (revision 2, after the spike).** The changes are in bold. The reasons are in §14.3.

| # | Task | Size |
|---|---|---|
| P1.1 | Spike: **done** (runs S1-S3, §14). The workflow and scripts stay on `spike/macos` | (M, spent) |
| P1.2 | **Done (§15).** Engine: `LookupAccount` (darwin) from `id -P <uid>` (10 fields: home 9, shell 10), `ReadBootID` from `kern.bootsessionuuid`, `Supervisor` check, `LEM_TMUX_SOCK`, `hostCapabilities`, `flushInput`, log file with `dup2` and rotation | M |
| P1.3 | **Done (§15).** Engine: `pcblist_n` listener table. **The layout is known (§6.6.1): `pack(4)` offsets, record-length check per kind, walk by lengths, ignore `xig_count`, `inp_vflag` mapping.** Linux-lane unit tests over the **recorded fixtures** from the spike branch and over truncated or mis-sized copies | M → **S-M** |
| P1.4 | Installer: `launchdSupervisor`, `darwinHost`, the `Host` method changes, per-OS layout and names, `run/`, `cmd/lem` seam by build tag. **`Stop` polls `launchctl print gui/<uid>/<label>` until it exits 113 (bootout is asynchronous); the "loaded" test is that exit status; the exit statuses 3 (bootout, not loaded), 5 (bootstrap, already loaded), 113 (no such service) and 125 (no gui domain) are mapped, and anything else fails closed** | L |
| P1.5 | Plist templates, renderer, verifier, R-13 darwin case; per-GOOS allowlist; `TarballName(goos, arch)`. **`@LEM_BIN@` must be `V/lem`, because `procargs2` does not resolve symlinks** | M |
| P1.6 | `install.sh` darwin path and its cases (`gui/<uid>` check, exit 125 → §6.3 text; verifier `minisign`, or OpenSSL ≥ 3 on `PATH`; Rosetta refusal); `package.sh` darwin tarball, licences | M |
| P1.7 | **Done (§15).** Linux lane: darwin cross-compile, vet, `go test -c` in `scripts/go-test.sh` | S |
| P1.8 | Docs: README prerequisites (`brew install tmux minisign`), §6.3's lifetime text, Apple `container` note. **Plus: Local Network (allow "a.out"/lem, may be asked again after an update), Full Disk Access for tmux at its Cellar path (again after `brew upgrade tmux`), a Login Items entry named "lem"** | S |
| **P1.9** | **A minimal macOS CI job, brought forward from phase 3.** *Done except the install step (§15).* The spike showed that a hosted job can bootstrap into `gui/<uid>` (§9.2), so phase 1 need not wait for the full lane to run the security test on a real Mac. The job: native `go test` of the darwin readers (`pcblist_n`, `procargs2`, `id -P`, boot ID); the `SECURE:` foreign-listener test (a `sysadminctl` user listens and must be refused `foreign_listener`), seen failing before P1.3's reader lands; and `install.sh` → `lem install --no-enroll` with both jobs loaded, then `lem uninstall --yes`. It also checks the image property of §9.2 first. Guarded by the P3.1 checks, in their simplest form | **S-M (new)** |
| **P1.10** | **Manual checklist, first pass, on a real Mac (not a runner)**: what the runner cannot show. A quarantined tarball is blocked; TCC prompts or EPERM for a pane reading `~/Documents`; the Local Network alert's text and whether it returns after an update; the Login Items entry after logout and login; `kern.bootsessionuuid` changing at a reboot; and the stale socket after a real reboot | **S (new)** |

Sizes: P1.3 shrinks by about a day; P1.9 adds 2-3 days, and P3.3 later shrinks by about as much
(P3.3 below). The remainder of phase 1 after the spike is about 15-20 days. The sequencing changes:
P1.9's `SECURE:` test lands before P1.3's reader, so the control is seen failing on a Mac (§6.6).

At the end of phase 1, `lem install` and a plain `lem uninstall` (bootout and the delete set) work
on darwin. `lem update` refuses on darwin with "not yet supported: reinstall". P1.9's minimal job
and P1.10's manual checklist stand in for the full CI lane. **No release carries the darwin tarball before phase 3 lands.**
Once published, the darwin allowlist and placeholders are frozen, and they should be frozen only
after the lane has exercised an update.

**Phase 2: update, rollback, uninstall parity.** About 6-9 days.

| # | Task | Size |
|---|---|---|
| P2.1 | Health check on launchd (PID stability, `procargs2`, exit status 3). A row without a PID means "throttled or exited" (§6.7) | M |
| P2.2 | Update and rollback sequences with plist re-render and re-bootstrap; `--restart-terminals`. Every re-bootstrap waits for `Stop`'s poll (§6.1) | M |
| P2.3 | `insideLem` by ancestry, detached re-run, uninstall's delete set with plists and the socket | S-M |
| P2.4 | `lem status` darwin lines | S |
| P2.5 | The launchd-semantics fake in `installtest`, and the flows over it | M |

Phase 2 is implemented on `feat/macos-phase2`; what is where, and where it departs from §6.1 and
§6.7 (the re-run's log in `~/Library/Logs`, the detached re-run's own check, "revoked" by the
engine's `revoked` file), is in `0008-implementation-notes.md`, "Phase 2".

**Phase 3: CI lane.** About 5-8 days.

| # | Task | Size |
|---|---|---|
| P3.1 | The macOS guard (`e2e/macos/entry.sh`) and its refusal tests (G-1 analogue) | S |
| P3.2 | Native builds of `lem-control`, `fakeoidc`, probe for darwin; a local https release server | M |
| P3.3 | `macos.yml`: the §9.2 lifecycle, logs uploaded, no `continue-on-error`. Extends P1.9's job, so it is about 2 days smaller than in revision 1. LAN checks, if any, run over SSH to localhost (§6.11) | M → **S-M** |
| P3.4 | `release-verify.yml` macOS job (R-10 for the darwin tarball) | S |

Phase 3 as built (`feat/macos-phase3`, `0008-implementation-notes.md`, "Phase 3"): P3.1's guard
in its simplest form (P1.9's) and P3.4 are done, and the release pipeline builds, compares (R-08)
and verifies the darwin tarball while the gate keeps it out of releases. P3.2 and P3.3 (a control
plane, IdP and probe on the runner) are not: the owner's checks on a real Mac
(`docs/macos/manual-checks.md`) connect an engine to `https://app.lem.gg` instead. Opening the gate
is one change (`feat/macos-release-gate`) that waits for those checks.

Phase total: about 26-37 engineer-days, unchanged in sum. The spike removed the main uncertainty:
none of its results calls for a different supervisor, installer shape or listener source.

## 12. Open questions for the owner

1. **macOS floor.** *Default:* macOS 15 (Sequoia) and later, tested on `macos-15`, with `macos-26`
   added when 15 retires. *If 14:* no CI runner exists any more (`macos-14` is retired), so it would
   be "best effort". **Decided by the owner (2026-11-30): macOS 15 and later.** The spike ran on
   15.8.2 and 26.7.2 with identical results, so a lane on both is cheap.
2. **Intel Macs.** *Default:* no. The build is free (it compiles [X]), but testing is not: Intel
   runners are being retired (Fall 2027) [P17], and a second tarball adds a frozen allowlist row and a
   lane. *If yes:* `lem_V_darwin_amd64.tar.gz`, `install.sh` accepts `x86_64`, the lane runs on
   `macos-15-intel` too. **Decided by the owner (2026-11-30): Apple silicon only.**
3. **Running with nobody logged in** (a system LaunchDaemon with `UserName`, installed with sudo).
   *Default:* not supported; the docs explain automatic login and FileVault. *If supported:* an
   ADR-0005 §6.6 exception (printing a `sudo` command, as linger does on distributions that refuse
   it), a second plist pair, and terminals without the login keychain. **Decided by the owner
   (2026-11-30): not supported. The docs explain automatic login (§6.3).** The spike adds one fact:
   a `user/<uid>` domain exists even for a user who never logged in, but a LaunchAgent plist
   bootstrapped there failed with 5 [V S1]. So it is no back door to "nobody logged in".
4. **Revoked engine under launchd.** *Default:* keep exit status 3 and let launchd respawn every 30 s.
   Each respawn exits before any network I/O. *If the noise matters:* the engine, on revocation,
   also runs `launchctl bootout` on its own label so it stays down until `lem install`. That is
   an engine acting on its supervisor, which Linux does not need.
5. **Developer ID signing later?** *Default:* no Apple account; ad-hoc only (§3). *Revisit if* the
   spike shows TCC or Local Network grants resetting on every update in a way users cannot live with,
   or if a `.pkg` is ever wanted. Either way it is the USD 99/year program plus notarization in the
   release ceremony. **Decided by the owner (2026-11-30): no Developer ID signing or notarization;
   `curl | sh` installs with Go's ad-hoc signature.** The spike's input for a later revisit: Local
   Network identifies the binary by executable UUID, which changes with every build, so its alert
   may return after each update (§6.11). TCC could not be measured (§6.5).
6. **The macOS lane runs the installer as the runner user** (§9.2), not as a throwaway user, because
   only the logged-in user has a `gui/<uid>` domain. *Default:* accept, with the guard requiring a
   GitHub-hosted VM, a boot-bound marker and the run ID. *If not accepted:* the lane can test only a
   `user/<uid>` domain, which is not what users get. The spike shows the default works: the runner
   user is the logged-in console user and its `gui/501` domain accepts bootstraps from the job
   [V S1]. A second user created with `sysadminctl` has no `gui/` domain (exit 125).
7. **When the lane runs.** *Default:* trunk pushes and PRs touching darwin-relevant paths. *If every
   PR:* free on the public repo, but it adds 15-20 minutes and uses one of five macOS slots.
8. **`gg.lem` as the launchd label prefix.** *Default:* yes (lem.gg is the project's domain). It is
   frozen at the first darwin release, like the systemd unit names.
9. **The ad-hoc identifier.** *Default:* keep the Go linker's `a.out` unless the spike shows it in
   the Login Items pane. *If it shows:* re-sign ad hoc as `gg.lem.lem` in the release build with a
   pinned `rcodesign`, which is one more pinned tool and one more reproducibility check (R-08).
   **Spike result:** the Login Items pane does not show it. BTM names the item `lem`, after the file
   [V S1]. So the default's condition is not met, and the default stands. The identifier does show
   elsewhere: Local Network privacy names the binary `a.out` (`found bundle id a.out by PID`)
   [V S2], so the alert, when one appears, would say "a.out". Re-signing would change that name
   only, not the per-update identity. *Recommendation:* keep the default for phase 1. Reconsider
   if P1.10's manual check shows the alert text naming "a.out" to users.

## 13. Edits to other ADRs, if accepted

- **ADR-0004 §4.1.1:** "`systemd --user` is required" becomes "a supported supervisor is required:
  `systemd --user` on Linux, launchd (`gui/<uid>`) on macOS (ADR-0008)". The unit bullets gain the
  plist equivalents of §6.2. **§11:** "Linger" gains "macOS: no equivalent; the engine and shells run
  while the user is logged in (ADR-0008 §6.3)". It also records that the macOS engine job has no
  `NoNewPrivileges`. **T35:** "or no supported supervisor".
- **ADR-0005 §2.7 and §10:** the macOS row becomes "Yes (arm64, macOS 15+, from release N), with a
  GUI login; see ADR-0008". The notarization note is removed with §3's reasoning. **§4.1:** add
  `lem_V_darwin_arm64.tar.gz`. **§6.2-6.3:** the darwin checks of §6.9 and §6.7. **§11.1:** the macOS
  guard and the Q6 exception. **Q5:** the premise "notarization is required" is superseded by
  ADR-0008 §3.

## 14. Spike results (P1.1)

### 14.1 Runs

All three runs are of the workflow `macOS spike` on branch `spike/macos`, cut from `95cebb7`. Each
had one Linux job, which cross-built darwin/arm64 with Go 1.25.14, `CGO_ENABLED=0` and `-trimpath`,
and two macOS jobs, `macos-15` (macOS 15.8.2 24H232, image 20261123.0558.1, xnu-11417.140.69) and
`macos-26` (macOS 26.7.2 25G332, image 20261123.0526.1, xnu-12377.161.15). All were arm64
`VirtualMac2,1` (Apple M1, virtual), and every job succeeded.

| Run | Commit | URL | What it added |
|---|---|---|---|
| S1 | `58bfd7f` | https://github.com/lem-app/lem/actions/runs/46346251808 | P1.1(a)-(n). Its pcblist offsets were wrong (natural alignment), which found the `pack(4)` |
| S2 | `d673732` | https://github.com/lem-app/lem/actions/runs/46347180609 | `pack(4)` offsets and a record-length check; a bootout timeline; `launchctl list` over SSH; Local Network over SSH; TCC responsibility; BTM after a change and a removal; bottle quarantine |
| S3 | `571c7ac` | https://github.com/lem-app/lem/actions/runs/46348048893 | OpenSSL on `PATH`; bootstrap right after bootout; recorded fixtures |

`gh run view <id> --log` gives the full output. Each task's block runs from `===== BEGIN P1.1(x)`
to `===== END`, and its one-line `===== RESULT` repeats in the final `SUMMARY`. Artifacts
(`spike-out-macos-*`: the log, `summary.txt`, `sfltool dumpbtm` dumps, raw `pcblist_n` buffers)
are kept for 14 days.

**The spike's workflow (`.github/workflows/macos-spike.yml`) and scripts (`scripts/spike/`:
`macos-probe.sh`, `verify-like-install.sh`, `probe/main.go`, `pcblayout.c`, `fixtures/`) live on
the `spike/macos` branch only. They are throwaway measuring tools, not for the trunk.** They create
a user, enable sshd and use sudo on a disposable VM. Only the fixtures are meant to be copied
(into P1.3's `testdata/`), and the ADR text is the only part of the branch meant to be merged.

### 14.2 Results

One line per task. The evidence is the output quoted. Both versions agreed unless noted.

| Task | Result | Evidence (run: output) | Mark |
|---|---|---|---|
| **(a) bootstrap from a job** | **Works.** The job runs in the runner's Aqua login session and can bootstrap LaunchAgents into `gui/501`; they run | S1: `launchctl managername` → `Aqua`; `launchctl bootstrap gui/501 …hello-plain.plist` → `[exit 0]`; job output `lem 0.0.0-spike (commit spike)`; print `domain = gui/501 [100002]`, `type = LaunchAgent` | [V] |
| (a) quarantine after curl | None, by any of the three fetch forms, and none after `tar -x` | S1: `quarantine(direct.tar.gz) = none`, `(piped.tar.gz) = none`, `(https.txt) = none`, `(extracted lem) = none` | [V] |
| (a) codesign of the cross-build | Ad hoc, linker-signed, `a.out`; byte-identical to a native build; runs with no prompt | S1: `flags=0x20002(adhoc,linker-signed)`, `Identifier=a.out`, `CROSS_VS_NATIVE: identical` (`31989ca6…`), `spctl … rejected` (expected), `minos 12.0` | [V] |
| (a) quarantined copy | Not blocked **on the runner** (SIP off), so the browser-download failure stays [P3] | S1: `com.apple.quarantine: 0083;…;Safari;`, `tmo 20 lem-q version` → `[exit 0]`; tar propagated the attribute | [V] / open |
| (b) `print gui/<uid>` | 0 when logged in, also over SSH; **125** for a user with no GUI login; `user/<uid>` exists regardless | S1: `print gui/501 … rc=0`; `Could not print domain: 125: Domain does not support specified action`; `print user/502 rc=0`; over SSH `managername=Background`, `print gui rc=0`, and the SSH-bootstrapped job printed `managername=Aqua` | [V] |
| (c) LibreSSL | **LibreSSL 3.3.6** on 15 and 26: no BLAKE2b, no `-rawin`, no Ed25519 key; cannot verify at all; fails `install.sh`'s check | S1: `LibreSSL 3.3.6`; `dgst -blake2b512` → usage, `[exit 1]`; `refused: '/usr/bin/openssl pkey' does not accept the key as Ed25519: unable to load Public Key` | [V] |
| (c) OpenSSL 3/4, minisign | Homebrew `openssl@3` 3.5.9 and OpenSSL 4.1.0 (26's `PATH`) verify with `install.sh`'s commands; 1.1.1w (15's `PATH`) is refused; minisign 0.12 verifies, prehashed by default | S1/S3: `pkeyutl -verify -rawin: rc=0 out='Signature Verified Successfully'`, tampered → `refused`; `Option unknown option -rawin` (1.1.1w); `minisign -q -V -P …` → 0, tampered → 1; signature bytes `4544` (ED) | [V] |
| (c) `sha256sum` and other tools | `/sbin/sha256sum`, GNU format, `-c` works; all `install.sh` tools present | S1: `ba7816bf…  /Users/runner/spike/abc`, `abc: OK`; `/bin/sh` = bash 3.2.57 | [V] |
| **(d) bootout** | **Asynchronous**: returns in 20-60 ms; the job stays loaded until its process exits; SIGKILL at `ExitTimeOut`; default exit timeout 5 s | S2: `bootout took 0.030 s; right after it returned: list row=[17209 0 …] print=loaded main=alive`, then `t+4.12s main=gone … row=[] print=gone`; ignore-TERM job gone at `t+6.12s` with `ExitTimeOut` 6; `exit timeout = 5` | [V], corrects §6.1 |
| (d) kill scope; setsid | Job exit kills its process group; `setsid`/`setpgid` children survive; a `setsid` child of a tmux pane outlives bootout of the tmux job | S1/S2: `samepg=gone nohup=gone setsid=alive ownpg=alive`; `SETSID-SURVIVED` | [V] |
| (d) bootstrap after bootout | Fails with 5 until the job has gone; succeeds after polling `print` | S3: `bootstrap right after bootout rc=5, after polling print until gone rc=0` | [V] |
| (e) account | `id -P <uid>`: 10 fields, home 9, shell 10; no `getent`; not in `/etc/passwd` | S1: `runner:********:501:20::0:0:Anka:/Users/runner:/bin/bash`; `command -v getent` → `[exit 1]` | [V] |
| (f) boot ID | `kern.bootsessionuuid` via `unix.Sysctl`, readable by a standard user, stable within the boot | S1: `unix.Sysctl(kern.bootsessionuuid) = "0D2444FC-8BAB-4C97-B82E-60A3CDC37283" err=<nil>` (same for uid 502) | [V]; change at reboot open |
| **(g) `pcblist_n`** | **Unprivileged read of every listener's UID works**; layout `pack(4)`, item 616 bytes, `so_uid` at 64 of `xsocket_n`; identical on 15 and 26 and in XNU source since macOS 14 | S2: `SELFTEST 127.0.0.1:49205: OK … uid=501(want 501) last_pid=18322`; `record shape x19: item=616 inpcb=104 socket=104 tcpcb=204`; uid 502, 0 and 501 listeners read back by the admin user, by a standard user and from a LaunchAgent (`FIND: OK uid=502`); raw bytes in §6.6.1 | [V], corrects §6.6 |
| (h) `O_NOFOLLOW` | `ELOOP` for a file symlink; **`ENOTDIR`** for `O_DIRECTORY` on a directory symlink; APFS case-insensitive | S1: `openat(symlink->file, O_NOFOLLOW) -> errno 62 (ELOOP)`; `openat(symlink->dir, O_DIRECTORY\|O_NOFOLLOW) -> errno 20 (ENOTDIR)` | [V], refines §4.2 |
| (i) `procargs2` | The exec path as given, **not resolved**; `EINVAL` for another user's process | S1: `exec_path="/Users/runner/.local/lib/lem-spike/current/probe"` for a job started through the `current` symlink; `PROCARGS pid=10468: error invalid argument (errno 22)` | [V] |
| (j) tmux under launchd | §6.2's template works: pane is a real pty, login-shell environment, `brew` on `PATH`; stale socket replaced after SIGKILL and after a planted dead socket; graceful stop leaves the file | S1: `PANE tty=/dev/ttys000 … TERM=tmux-256color`, `PANE brew=/opt/homebrew/bin/brew`; `after SIGKILL: socket file remains (stale)`, `respawned: pid 11089 -> 11404 after 10.5 s`, `new-session … [exit 0]`; `socket after a graceful bootout: still there`; 122-byte path → `File name too long` | [V] |
| (k) TCC | Responsible process for a pane is **tmux at its Cellar path**. Prompt or EPERM: **not measurable** on the runner (SIP off, Full Disk Access pre-granted to bash) | S2: `responsible path = /opt/homebrew/Cellar/tmux/3.8/bin/tmux`; all protected folders readable from bash and zsh panes; `kTCCServiceSystemPolicyAllFiles\|/bin/bash\|2` | [V] / open |
| **(l) Local Network** | **Applies to the LaunchAgent and blocks multicast** (`EPIPE`) until answered; SSH exempt; identity = executable UUID (new per build), name = `a.out`; own-LAN-address unicast unaffected | S2: engine `224.0.0.251:5353=EPIPE`, SSH `=ok`; `Got local network blocked notification: pid: 20018, uuid: 75F004A3-…`; variant b `uuid: 42FBF7B8-…`; `LocalNetwork: found bundle id a.out by PID`; `prompting for hosted-compute- (a.out)` | [V] |
| (m) Login Items | BTM lists `Name: lem` (file name), `Developer Name: (null)`, `Identifier: 8.<label>`; an update-like change keeps the one entry; removal does not drop it within 3 s | S1/S2: `Name: lem`, `Disposition: [enabled, allowed, visible, notified]`; after the change `1 entries; Executable Path: …/V1/probe; Generation: 1`; after `rm` the entry was still listed | [V], corrects §6.7 |
| (n) `launchctl list` | Header `PID\tStatus\tLabel`; `- 0`, `- 3`, `- -9`, `<pid> 0`; KeepAlive exit-3 job shows `- 3` between respawns; same rows from the job, a LaunchAgent and SSH; dictionary form gives raw wait status (768) | S1: `0000000 P I D \t S t a t u s \t L a b e l \n`; `t+18s row [- 3 gg.lem.spike.n-ka3]`, `runs = 5`; `"LastExitStatus" = 768`; double bootstrap rc 5, bootout not loaded rc 3, kickstart/print not loaded rc 113 | [V] |
| extra: bottle quarantine | A Homebrew bottle carries none | S2: `quarantine(/opt/homebrew/Cellar/tmux/3.8/bin/tmux) = none` | [V] |
| extra: engine template | `lem agent run` under the §6.2 engine plist starts and exits 1 when not enrolled; respawned | S1: `identity.key: open /Users/runner/.local/state/lem/identity.key: no such file or directory`, row `- 1 gg.lem.agent` | [V] |

**The two answers the design depended on:**

1. **A CI job can `launchctl bootstrap gui/$(id -u)` a LaunchAgent, and the job runs**, on both
   `macos-15` and `macos-26`, including with the §6.2 templates and over SSH to localhost. The
   lane design (§9.2) holds. It rests on an undocumented property of GitHub's image, which the lane
   checks first (§10).
2. **`net.inet.tcp.pcblist_n` gives an unprivileged process the owner UID of every TCP listener**,
   other users' and root's included, for IPv4, IPv6 and dual-stack sockets. It is a usable
   replacement for `/proc/net/tcp` in the ADR-0004 §4.2 guard. The layout (§6.6.1) is `pack(4)`
   with fixed record lengths, and it is identical in XNU source from macOS 14 to 26 and on the
   15.8.2 and 26.7.2 kernels measured. It is private, so the reader checks every record length
   and fails closed.

### 14.3 What changed in the design

- **bootout is asynchronous** (§6.1). `Stop` polls `print` until it exits 113, and `Restart` and
  every update or rollback wait for that poll before bootstrapping (else exit 5). Revision 1 already
  said "poll", but on `launchctl list`. `print`'s exit status is the narrower test, and the list
  row only disappears at the same moment anyway.
- **The `pcblist_n` reader needs `pack(4)` offsets and a per-kind length check**, must ignore
  `xig_count`, and maps `inp_vflag` 0x3 to `TCP6` (§6.6.1). Revision 1's "XNU's public headers"
  was wrong: the structs are private and absent from the SDK. P1.3 is smaller, because the
  layout and fixtures now exist.
- **`@LEM_BIN@` = `V/lem` is required** (§6.2): `procargs2` reports a symlink path unresolved.
- **The exit statuses are part of the launchd mapping**: 3, 5, 113, 125 (§6.1, P1.4).
- **`O_DIRECTORY|O_NOFOLLOW` on a symlink gives `ENOTDIR` on darwin.** The existing mapping
  covers it. A darwin test pins it.
- **Login Items does not drop the entry when the plist goes**, and does not refresh it on update
  (§6.7, §6.11). Uninstall leaves BTM alone, and the docs say the stale entry is harmless.
- **Local Network blocks the engine's multicast** until the user answers, with a new identity per
  build, named `a.out` (§6.11). Accepted under the owner's no-Developer-ID decision. The docs (P1.8)
  say so. Q9's trigger moved from Login Items, which shows "lem", to the Local Network alert's
  text.
- **The CI job is itself under Local Network privacy**, and the image has SIP off with TCC
  pre-grants (§9.2). LAN checks in the lane go over SSH. TCC and Gatekeeper go to the manual
  checklist (P1.10).
- **`install.sh`'s verifier rule stands**, with a sharper note: the base system cannot verify, and
  Homebrew's `openssl` may be 1.1 (refused, falls through to `minisign`) or 4.x (accepted, works).
- **Phase 1 gains P1.9**, a minimal macOS CI job, because (1) above makes it cheap and the
  `SECURE:` test needs a Mac to be seen failing. It also gains **P1.10**, the first manual
  checklist. The phase total is unchanged (§11).

### 14.4 What remains unverified

- **TCC on a real Mac:** whether a pane reading `~/Documents` prompts on the Mac's screen or gets
  EPERM, and whether a grant to tmux survives `brew upgrade tmux`. The runner pre-grants and has SIP
  off. (P1.10.)
- **Gatekeeper's block of a quarantined binary** (`lem install --from` after a browser download).
  Not enforced on the runner. (P1.10.)
- **The Local Network alert as a user sees it:** its text, whether "Allow" persists across an
  update (the UUID changes), and unicast to another LAN host. The runner has no LAN peer, and its
  alert is never answered. (P1.10.)
- **What happens at a reboot or logout:** a new `kern.bootsessionuuid`, the stale socket after a
  real reboot, LaunchAgents stopping at logout and starting at login, and BTM's stale entry after
  login. Impossible in a job. (P1.10.)
- **`$TMPDIR` cleanup** of unaccessed files (the reason the socket is not in `$TMPDIR`). It
  needs days.
- **Network file system type names** for preflight's `getfsstat` check (`smbfs`, `nfs`, …). No
  network mount was available.
- **`ProcessType Interactive`'s effect** on scheduling. launchd accepts the key, but the effect
  was not measured.
- **Loopback dialled from a LaunchAgent under Local Network privacy.** The Mac's own LAN address
  worked, and loopback is outside TN3179's scope, but `127.0.0.1` was not dialled from the engine
  itself. The P1.9 job does that in passing.
- **Future macOS versions:** `pcblist_n`, the `launchctl` output and the exit statuses are all
  unpromised. The lane is the guard.

## 15. Implementation notes: phase 1, engine runtime (P1.2, P1.3, P1.7, P1.9)

Branch `feat/macos-agent-runtime`, PR #123 against `refactor/platform`. The installer half
(P1.4-P1.6, P1.8) is separate work; nothing under `internal/install`, the plist templates,
`install.sh` or `scripts/release/` changed here. Linux behaviour is unchanged with one exception,
`FindListener` now seeing an `::ffff:0.0.0.0` listener (N1 and V1, below). The moved Linux code is
byte-identical, every Linux default is the previous one, and `scripts/go-test.sh` and
`scripts/e2e.sh` pass.

**Where the code is.** Parsers in untagged files, tested in the Linux lanes; the syscall or exec
edge in `_darwin.go`, with a `!darwin` file holding the previous Linux code:

| Task | Parser (untagged) | darwin edge | Linux (`!darwin`) |
|---|---|---|---|
| P1.2 account, boot ID | `tmux/passwd_bsd.go`: `parseMasterPasswd`, `parseBootSessionUUID` | `tmux/platform_darwin.go`: `/usr/bin/id -P`, `unix.Sysctl("kern.bootsessionuuid")`, `supervisorRunning` = nil, `DefaultSocket` = `$LEM_TMUX_SOCK` (absolute only) | `tmux/platform_other.go` (getent, `/proc`, `SystemdUserRunning`, `XDG_RUNTIME_DIR`) |
| P1.2 linger | | `resources/linger_darwin.go`: false | `resources/linger_other.go` |
| P1.2 flush | | `cmd/lem/flush_darwin.go`: `TIOCFLUSH`, `FREAD` = 1 | `flush_linux.go` (unchanged); `flush_other.go` is now `!linux && !darwin` |
| P1.2 log file | `cmd/lem/enginelog.go`: rotation and open rules | `cmd/lem/enginelog_darwin.go`: `LEM_LOG_FILE`, `dup2` onto 1 and 2 | `enginelog_other.go`: no-op |
| P1.3 listener table | `loopback/pcblist.go`: `ParsePcblist` | `loopback/tables_darwin.go`: `unix.SysctlRaw("net.inet.tcp.pcblist_n")`, ENOMEM retried twice | `tables_other.go`: none, so `/proc` as before |

`tmux.Config.Systemd` is now `Config.Supervisor`. On darwin `ReadTables("/proc")` and the resolver's
capability check read `pcblist_n`; another `ProcRoot` is still read as a `/proc` directory, which
only tests supply, so the existing guard tests run unchanged on the Mac over the live table. The log
file is opened before anything else in `lem engine run`; a symlink, a FIFO or another user's file is
refused, the mode is forced to 0600, and a file that cannot be opened is reported on stderr while
the engine runs on (a missing log is no reason to stop serving).

**P1.7.** `scripts/go-test.sh` runs `GOOS=darwin GOARCH=arm64 go build ./...`, `go vet` of
`cmd/lem`, `internal/engine`, `internal/install` and `internal/release`, and links every one of their
test packages as a darwin test binary (20 packages).

**P1.3's tests (Linux lane).** Over the two fixtures, copied from `spike/macos` and checked against
the SHA-256 values §6.6.1 records: every listener and owner, `FindListener`'s levels, the TIME_WAIT
trap; `TestSECUREPcblistListenerOwner`, the guard's decision for uid 501; every truncation of the
buffer, every wrong length, unknown kind, out-of-order, missing or duplicated record, a bad
`inp_vflag`, `xso_protocol` or `t_state`, bytes after the trailer; `xig_count` changed without
effect; and a fuzz target. Each rule was planted out and its test seen failing (the PR lists them).

**P1.9, the macOS job** (`.github/workflows/macos.yml`, `macos-15` arm64, pushes to the trunk, PRs
touching darwin paths, and by hand). Its first step checks the §9.2 image property: GitHub-hosted,
darwin/arm64 and not Rosetta, `launchctl managername` = `Aqua`, the console user is the job's user,
`launchctl print gui/<uid>` succeeds, and the shell's audit session (`sudo launchctl procinfo $$`)
equals `gui/<uid>`'s `asid`. The session was 100003 in these runs, not the spike's 100002, so the
step compares the two and assumes no value. It then creates a standard user with `sysadminctl` and
runs the darwin tests natively with `CGO_ENABLED=0`: the whole loopback package over the live
kernel table, and the darwin tests of `tmux`, `resources` and `cmd/lem`. The foreign listener is a
copy of the test binary run with `sudo -n -u`: `/usr/bin/python3` as a fresh user took 7.7 s to
start in one run and more than 20 s in the next.

**Seen failing first** (§6.6). At `56235ef` the darwin reader was a stub returning an error, as darwin
had no listener table before. Run https://github.com/lem-app/lem/actions/runs/46351788212 failed:
`SECURE: no listener table, so no decision: pcblist_n reader not implemented`, and so did every guard
test over the real table. With the reader, run https://github.com/lem-app/lem/actions/runs/46352549234
passed (39 tests), quoting, for each of five shapes of uid 502's listener:

```
SECURE: 127.0.0.1 listener of lemforeign (uid 502) on port 49216: pcblist_n names uid 502; guarded dial to 127.0.0.1:49216 refused foreign_listener with 0 accepts; probe foreign_listener; app.create refused foreign_listener (listener uid 502, user "lemforeign")
SECURE: :: listener of lemforeign (uid 502) on port 49222: pcblist_n names uid 502; guarded dial to 127.0.0.1:49222 refused foreign_listener with 0 accepts; probe foreign_listener; app.create refused foreign_listener (listener uid 502, user "lemforeign")
pcblist_n read as uid 501: 52 tcp and 7 tcp6 rows, rows per owner uid map[0:21 501:38]
LookupAccount(501) from id -P: home /Users/runner, shell /bin/bash (dscl and os/user agree)
ReadBootID: kern.bootsessionuuid E6AD616A-BB23-498A-9CA3-DFCE281F8A09
LEM_LOG_FILE: stdout, stderr and a panic landed in the file (922 bytes); nothing on the original fds
flushInput (TIOCFLUSH, FREAD): 4 typed-ahead bytes discarded
```

The same run dialled `127.0.0.1` and `::1` from the job through the guard (`TestDarwinLiveOwnListeners`,
and T17-T21 over the live table), which §14.4 listed as unverified for loopback under Local Network
privacy: loopback connects. That was the job's shell, not a LaunchAgent.

**After review 1** (`reviews/macos-runtime-1.md`; each fix has a test seen failing without it):

- **S1.** `id -P` prints gecos (the Full Name) raw, and a Full Name may hold `:`. The parser now
  reads name, passwd and uid, then gid, change and expire (which must be numbers), from the left,
  and home and shell from the right. The uid check stays: `id -P 501` first looks up a user *named*
  501. If `id -P` fails or prints no entry for the uid (a directory offline or slow at login),
  `LookupAccount` takes the home from `os/user` by uid, with the uid checked, and the shell
  `/bin/zsh`, logged. 10 s bound the whole lookup. So a directory problem costs the user's shell,
  not the engine. The macOS job's second user is named `Lem: foreign listener`, and the live test
  reads its 11-field line.
- **N1, as corrected by V1 (the verification).** On a **darwin** table (`Tables.Darwin`, set by
  `ParsePcblist`), a listener of another uid makes the result ambiguous for an IPv4 dial, whichever
  level won. This counts only a listener at either wildcard level (0.0.0.0, or a tcp6 `[::]`,
  `::ffff:127.0.0.1` or `::ffff:0.0.0.0`) that serves IPv4. XNU's order among wildcard sockets is
  not the table's: an AF_INET6 socket on `::ffff:0.0.0.0` is a tcp row at level 2, but competes
  with `[::]` in XNU. Another user can also join a wildcard port with `SO_REUSEPORT`.
  - "Serves IPv4" is `Socket.V6Only == false`. Darwin sets `V6Only` from `inp_vflag` 0x2
    (without 0x1), and a v6-only row is also out of level 3, which it never serves. The review's
    first instruction applied the rule to every row on every platform. V1 showed why that was
    wrong: anyone may bind a v6-only `[::]:P` beside an IPv4 listener, on Linux and on darwin, and
    the rule then turned the user's app into `foreign_listener`, a local DoS.
  - **On Linux the cross-level rule does not run.** `/proc/net/tcp6` cannot show `IPV6_V6ONLY`,
    Linux's listener lookup already follows the levels (exact IPv4, then AF_INET, then AF_INET6
    wildcards), and a reuseport group is one uid. So the rule would close no bypass there, and
    would be only that lever.
  - **Linux decisions:** every decision is the previous one but one, and that one is a correction.
    `::ffff:0.0.0.0` in tcp6 is now a level-3 address, because Linux delivers IPv4 to an AF_INET6
    socket bound there. Before, `FindListener` did not see such a listener. Now the user's own one
    passes where it was `not_listening`, another uid's is refused where it went unseen, and a
    `none` pin with one present is refused. No other Linux table changes any decision: the
    restored cases (`exact`, `wildcard v4`) and `TestLinuxV6OnlyBesideIPv4AppIsAllowed` pin it.
  - Tests:
    - A darwin fixture with a dual-stack (0x3) `[::]` of another uid beside 0.0.0.0 is refused.
    - The same item made v6-only (0x2) is allowed. (Superseded on darwin: since the review of
      PR #309, S1-1 below, no `AF_INET6` row is trusted, and this case is refused.)
    - The live job shows that XNU lets `lemforeign` bind a v6-only `[::]:P` beside this user's
      `0.0.0.0:P`. The row reads `V6Only`, and a plain dial reaches this user's listener. (The
      guarded dial is now refused: the cost recorded below.)
- **N2.** The live SECURE tests include the darwin-only shape: `lemforeign` joins this user's
  `SO_REUSEPORT` wildcard listener (`0.0.0.0`, and `[::]` dialled as v4 and as v6), which XNU
  permits between two wildcard binds. The kernel lists both PCBs, and the dial is refused.
- **N3.** The darwin reader calls `sysctl(3)` itself, through `syscall.sysctl`, the symbol
  `golang.org/x/net/route` links and the standard library keeps for it. On `ENOMEM` it doubles the
  buffer, up to 64 MiB, instead of probing the size again. Unknown `inp_vflag` values on unrelated
  rows still fail the whole table. Tolerating them would make the parser decide which rows
  "could be the listener", and fail closed is the rule. One value is not unknown: `0`, a dead PCB
  that no lookup matches, gives no row and its records are still checked (§6.6.1, after #308).
  An unknown `xso_family` fails the table too.
- **N4.** The log file's owner check has a test: on Linux with the required uid moved, and on the
  macOS job with a 0666 file `sudo chown`ed to `lemforeign`. Not changed: a start-up failure of
  the log goes to stderr, which is `/dev/null` under launchd, and rotation is checked hourly.
- **N5.** On darwin `LEM_TMUX_SOCK` is used only if its parent directory is a real directory owned
  by the engine's uid and not group- or other-writable (`tmux/sockdir.go`). Otherwise terminals
  are unavailable, rather than attached to a tmux server another user put there.
  - **N-V3.** The parent's symlinks are resolved once, when the socket path is read, and the
    resolved path is both what is checked and what is used. So no symlink in an ancestor can be
    re-pointed after the check.
  - **N-V2** (`lem update` and `lem uninstall` are non-interactive on darwin) is installer
    territory.
- **N6** (the job triggers only on `refactor/platform`) stays as it is, until the trunk moves to `main`. Done 2026-12-01: the trunk is `main`.

**After the review of PR #308: a foreign socket's `inp_vflag`** (S2-pre in that review, which
predates the PR). The guard trusted `inp_vflag` to say which family a row serves, and the socket's
owner can change it for the length of the table read:

- **The kernel.** XNU's `tcp6_usr_bind` writes `inp_vflag` before it knows the socket is already
  bound: `0x2` for any IPv6 address, `0x1` for a v4-mapped one, `0x3` for `::` (the last two only
  without `IPV6_V6ONLY`). It then calls
  `in6_pcbbind` (or `in_pcbbind`), which takes the PCB table's `ipi_lock` exclusive and only then
  fails `EINVAL` on a bound socket, and the caller restores the old value. `get_pcblist_n` holds
  the same lock for its whole read. So a `bind()` on a bound dual-stack `[::]` listener that
  starts during a read holds that listener at `0x2` or `0x1` until the read ends, and every
  later item is copied in that state. Read from `bsd/netinet/tcp_usrreq.c`, `in6_pcb.c`,
  `in_pcb.c` and `in_pcblist.c` (apple-oss-distributions/xnu, `main`, 2026-12).
- **The attack.** Another local user joins the user's `SO_REUSEPORT` dual-stack `[::]:P` with
  their own (N2) and loops `bind([::1]:0)` on it. Their row reads `V6Only`, so an IPv4 dial
  found the user's `[::]` alone and was allowed, and XNU may then hand `127.0.0.1:P` to either
  socket. `bind([::ffff:127.0.0.1]:0)` does the same to an IPv6 dial: the row becomes a tcp
  `0.0.0.0`. A `none` pin was bypassed the same way, and `app.discover` listed the port as the
  user's own and sent it the title request. Without the race the dial is refused (N2).
- **Which fields an owner can change.** Only `inp_vflag`, of the ones the guard reads. `so_uid`
  comes from the socket's credential, set at `socket()`. The local address and port are written
  only under the lock, after the bound check. `t_state` leaves LISTEN only at close, or for good
  on a `connect()`. `connect()` refuses a socket with `SO_ACCEPTCONN`, but the owner can clear that
  bit on a socket that stays LISTEN: set `SO_RESTRICTIONS` `SO_RESTRICT_DENY_IN`, which needs no
  privilege, and call `listen()` again, which fails `EPERM` and clears it (`uipc_socket.c`). Such a
  `connect()` writes `inp_vflag` before it can fail, with no restore, and if it fails the socket
  may stay LISTEN; the address and `t_state` change only under the lock or for good. So it changes
  only what the row's `inp_vflag` says, which the rule below already distrusts. `IPV6_V6ONLY` can
  be set only before bind, and `xso_family` never changes. But
  `inp_vflag` need not agree with `IPV6_V6ONLY`, for one read or for good (S1-1, below).
- **The rule** (as first built; narrowed by S1-1 below). A darwin row was `VflagFixed` when its
  socket could not be flipped: `AF_INET` (`xso_family` 2) read as `0x1`, or `AF_INET6` (30) with
  `IN6P_IPV6_V6ONLY` read as `0x2`.
  `FindListener` reads a darwin table twice: as read, and with every other row also in the other
  family and not `V6Only` (a tcp `a.b.c.d` is also the tcp6 `::a.b.c.d`, the 16-byte field the
  kernel holds; a tcp6 row is also the tcp row of its last 4 bytes). The first reading's answer
  stands only when the second finds the same single uid. Otherwise the result is ambiguous and
  the dial is refused. So the second reading can refuse a dial and never allow one, and Linux
  tables are read once, as before.
- **Not the review's narrower fix.** The review suggested counting a foreign `V6Only` `[::]`
  only when it has `SO_REUSEPORT`. The owner can clear `so_options` while its bind waits (the
  socket lock is dropped then), and XNU's lookup does not read it, so the bit proves nothing.
- **Cost** (as first built; S1-1 below raises it). A foreign socket made with `IPV6_V6ONLY` was
  `VflagFixed` and did not refuse the user's IPv4 app (V1).
- **Linux has no such field.** `/proc/net/tcp*` shows the address, port, state and uid. Linux's
  `inet6_bind` checks for a bound socket, under the socket lock, before it writes anything, and
  `IPV6_V6ONLY` is refused once the socket has a port. Its `sk_uid` changes only on `fchown`,
  which needs `CAP_CHOWN` to name another uid. No change there.
- **Tests.** Platform-independent, each seen failing with the rule removed:
  - `TestSECUREDarwinUntrustedVflag` is synthetic. It plants each flipped shape: the review's,
    the `0x1` flip for `::1`, `none` pins, a flipped `[::1]` read as tcp `0.0.0.1`, and a flipped
    v4-mapped `127.0.0.1` read as tcp6. It also keeps the allowed cases allowed.
  - `TestSECUREPcblistForeignVflagFlip` plants it in both recorded buffers. Two dual-stack
    `[::]:47012` of uids 501 and 502 are read with 502's at `0x3`, `0x2` and `0x1`. Every dial for
    pin 501 is refused, and `app.discover` lists the port as foreign with no title request.
  - `TestSECUREPcblistListenerOwner`'s V1 case sets `IN6P_IPV6_V6ONLY` for its v6-only item; S1-1
    below makes it a refusal.
  - `TestPcblistVflagFixed` pins which recorded rows are trusted.
  - The plants were: no second reading (fails the three SECURE tests); every vflag trusted;
    `IN6P_IPV6_V6ONLY` not read (fails the `0x2` cases); `xso_family` not read (fails the `0x1`
    cases). The last three fail the recorded-buffer tests; the synthetic test does not parse.
- **On a Mac.** `TestSECUREDarwinForeignVflagFlip` (the macOS job) has `lemforeign` join the
  user's `[::]` and loop `bind()` on it, in both modes. On the PR's first run (macOS 15.8.2,
  `xnu-11417.140.69`, arm64) 2000 of 2000 reads caught the flip in each mode: the foreign row read
  as v6-only, or as a tcp `0.0.0.0`, on every read. So the kernel's side is confirmed, not only
  read in source. S1-1 below made the test prove itself.

**After the review of PR #309: an `AF_INET6` socket's `inp_vflag` is never trusted** (S1-1 in
that review). The rule above trusted an `AF_INET6` row with `IN6P_IPV6_V6ONLY` read as `0x2`. That
bit does not say what the kernel delivers by:

- **The kernel.** IPv4 input finds a listener by `inp_vflag & INP_IPV4` alone:
  `in_pcblookup_hash_locked` does not read `IN6P_IPV6_V6ONLY`, and the review found that
  `tcp_input.c` never names it. And another user
  can build a socket with the bit set and `inp_vflag` `0x3` at rest, on one `AF_INET6` socket with
  `SO_REUSEPORT`, while a thread loops the `pcblist_n` sysctl (holding `ipi_lock`):
  1. thread A calls `bind([::]:P)`: `tcp6_usr_bind` writes `0x3`, and `in6_pcbbind` drops the
     socket lock and waits for `ipi_lock`, with the port still 0;
  2. thread C calls `bind([::1]:0)`: it saves `old_flags` `0x3`, then sleeps in
     `inp_enter_bind_in_progress` behind A's bind, with the socket lock dropped;
  3. thread B sets `IPV6_V6ONLY`: `ip6_ctloutput` checks only that the port and address are
     unset, sets the bit and clears `INP_IPV4`;
  4. A binds; C wakes, fails `EINVAL` and writes back its stale `0x3`.

  The socket then listens (`tcp6_usr_listen` writes nothing once the port is set). Its owner's
  `bind([::1]:0)` loop makes its row read `IPV6_V6ONLY` with `0x2` for the whole read, which the
  rule trusted, so the user's `[::]` was alone again in both readings, and S2-pre's dial,
  `none` pin and `app.discover` bypass were back. The review read this order in
  `xnu-11417.140.69` (later macOS 15, the CI runner's 15.8.2) and `xnu-12377.121.6` (macOS 26);
  `xnu-11215.1.10` (macOS 15.0) refuses a second bind in progress before it writes anything, so
  the construction does not work there. The steps were re-checked against XNU source for this
  change (`tcp6_usr_bind`'s `old_flags` before `inp_enter_bind_in_progress`, which `msleep`s;
  `in6_pcbbind`'s `socket_unlock` before it takes `ipi_lock`; `ip6_ctloutput`'s `IPV6_V6ONLY`
  case). It was not run on a Mac before the macOS job below.
- **The rule now.** A darwin row is `VflagFixed` only for an `AF_INET` socket read as `0x1`.
  `bothFamilies` reads every tcp6 row in both families whatever its flag says, so no `AF_INET6`
  row, v6-only or not, is trusted. `inp_flags` is no longer read.
- **Why `AF_INET` rows stay trusted.** Checked in the same source: an `AF_INET` socket's
  `inp_vflag` is set to `0x1` once in `tcp_attach` and cleared only at detach (dead, §6.6.1).
  Its `pr_usrreqs` are `tcp_usrreqs`: `tcp_usr_bind`, `tcp_usr_listen` and `connect()`'s
  `isipv6 == 0` branch write no vflag, `connectx` dispatches by the socket's family, and a
  `IPPROTO_IPV6` option on it goes to `ip_ctloutput`, never to the `IPV6_V6ONLY` case. Its local
  address and port are written under `ipi_lock`. No comparable way to make its row mislead was
  found. That such a socket can start listening just after a read is the §4.2 window, the same as
  on Linux, which option (b) below would close.
- **Cost.** On a Mac with several accounts, another account's `AF_INET6` listener on `[::]:P`,
  a true v6-only one included, now makes the guard refuse an IPv4 dial to the user's app on port
  P, with `foreign_listener` ("the port is held by another user"), and `app.discover` lists the
  port as foreign. The same holds for another account's `AF_INET6` listener on an address whose
  last 4 bytes are `127.0.0.1` or `0.0.0.0`. An IPv6 dial to the user's `[::1]` beside it is
  unaffected, and another account's `[::1]` listener costs nothing. It is an availability lever
  for another local account, not delivery to the wrong user. A single-user Mac sees no change:
  the user's own sockets, dev servers and per-user services (AirPlay on 5000 and 7000) share the
  pinned uid, and the only system tcp6 listener in the recorded tables is root's `[::]:22` (sshd),
  whose `0.0.0.0:22` already refused that port. `TestDarwinLiveTableIsUnprivileged` logs every
  other user's tcp6 listener on the runner.
- **Not built, recorded as a later strengthening: (b) check after connect.** After the guarded
  `connect()` and before the first byte, read `pcblist_n` again, find the server-side PCB of the
  new connection (local port P, foreign port the dial's local port, loopback on both ends, matched
  in either family by the last 4 bytes so that no vflag flip hides it), and require its `so_uid`
  to be the pin, refusing when it is not found. `sonewconn` copies the listener's credential, and
  the accepted socket cannot be re-bound before the peer accepts it. It would close N2 and §4.2's
  window too, at one more sysctl per dial, and could let the table rule trust less.
- **Tests,** each seen failing with the old trust of `IPV6_V6ONLY` rows planted back (the parser
  marking them `VflagFixed`, `bothFamilies` skipping them):
  - `TestSECUREPcblistForeignVflagFlip` adds the poisoned shape to both recorded buffers: uid 502's
    `[::]:47012` with `IN6P_IPV6_V6ONLY` set, read as `0x2`. The dials, a `none` pin,
    `app.discover`'s listing and its title request are refused, and the test first checks that
    the single reading and the trust of `IPV6_V6ONLY` both allow that table. It also plants the
    wider shape: the poisoned `[::]` beside the user's `::ffff:0.0.0.0`.
  - `TestSECUREPcblistListenerOwner`'s V1 case and `TestSECUREDarwinWildcardLevelsShareOneUID`'s
    v6-only cases are refusals now; `TestSECUREDarwinUntrustedVflag` refuses a tcp6 row marked
    `VflagFixed`.
  - `TestPcblistVflagFixed` checks every recorded row against its own bytes: `VflagFixed` exactly
    for `AF_INET` with `0x1`, while the two v6-only listeners do carry the bit.
  - `TestPcblistFailsClosed` fails an unknown `xso_family`, on a live or a dead item.
  - `TestDarwinListenerRowsBothReadings`: when both readings agree on one uid, the program check
    gets the rows of both (review S3-4), not the first reading's alone.
  - The fuzz target counts dead items and requires exactly one row per live item.
- **On a Mac, self-proving.** `TestSECUREDarwinForeignVflagFlip` fails when the flip is never
  seen, when a bind loop cannot start, and when the kernel refuses the join (N2 says it allows
  it). Each captured table is also judged by the single reading (the rule before S2-pre's fix)
  and by the trust of `IPV6_V6ONLY` (PR #309's first rule), both kept as test-only helpers: the
  single reading must allow the dial on at least one captured table while the rule refuses all
  of them, which is the with-and-without evidence from one run. A third mode, `poisoned`, has
  `lemforeign` build S1-1's socket (bounded: 20 000 attempts or 90 s), check that its own row
  reads `IPV6_V6ONLY` with `0x3`, listen, and loop `bind([::1]:0)`; there the trust of
  `IPV6_V6ONLY` must also allow at least one captured table. With the user's listener closed,
  plain IPv4 connects then show whether the kernel hands IPv4 to that socket. If the socket cannot
  be built on the runner's kernel, the mode skips and says so with the kernel version and the
  attempts. `TestDarwinForeignV6OnlyBesideOwnIPv4` now shows the cost live: a true v6-only
  foreign `[::]` beside the user's `0.0.0.0` is refused, while a plain IPv4 dial reaches the user.
- **What the macOS job showed** (macOS 15.8.3, `xnu-11417.140.69`, arm64, PR #309's runs at
  `e124ac1b` and `a2e36c0d`):
  - `lemforeign` built S1-1's socket in 6 and then 3 attempts (16-44 ms): its row read
    `IPV6_V6ONLY` (`inp_flags` `0x808000`) with `inp_vflag` `0x3`, LISTEN. So the construction
    works on the runner's kernel.
  - With the user's listener closed, 18 of 20 plain IPv4 connects to `127.0.0.1:P` were accepted
    by that `IPV6_V6ONLY` socket. So XNU does hand IPv4 to it, as S1-1 says.
  - Beside the user's `SO_REUSEPORT` `[::]:P`, 20 of 20 plain IPv4 connects made right after the
    socket was built went to the user's listener, none to it. That a connection reaches the other
    user's socket while the user's is listening was therefore not seen; it rests on XNU's choice
    among mapped wildcards (for example after the user's server restarts and binds again).
  - In every mode, all 2000 captured tables (1995 in `poisoned` mode, the other 5 caught the row at
    rest) showed the flip; the single reading allowed the dial on every flipped table, the trust
    of `IPV6_V6ONLY` allowed it on every `poisoned` one and on none of the others, and the rule
    refused all 2000. 200 of 200 guarded dials were refused, and no listener saw one.
  - Two bind-loop threads can leave a socket at `0x2` for good: one saves the other's `0x2` as
    its old value. The first run's poisoned socket took no IPv4 afterwards for that reason; the
    `poisoned` mode loops in one thread. This only ever removes IPv4 from a socket.
  - The other users' tcp6 listeners on the runner: root's `[::]:22` alone.

**Left for the installer half** (P1.4-P1.6, P1.8, and P1.9's install step): the plists must set
`LEM_TMUX_BIN`, `LEM_TMUX_SOCK` (absolute, at most 100 bytes) and `LEM_LOG_FILE` exactly as §6.2
shows, because the engine reads nothing else on darwin; `lem install` must create `run/`; and P1.9's
job gains `install.sh` → `lem install --no-enroll` with both jobs loaded, then `lem uninstall --yes`.
`tmuxtest`'s `/proc` reader (§4.5) and the tmux-backed tests on a Mac are not done either; the tmux
tests skip without tmux on the runner.

## Appendix A. Sources (read 2026-11-29)

Gathered by web research for this ADR, by reading these pages (and, where a GitHub page would not
load, the same repository files through the read-only GitHub API). Where a statement rests on an
inference from a source rather than its words, the text says so.

- P1 Go's linker signs darwin/arm64 output: golang/go issue #42684 ("cmd/link: code-sign on
  darwin/arm64", Go 1.16; the Go 1.16 release notes themselves do not mention it);
  `src/cmd/link/internal/ld/macho.go` (signing gated on darwin/arm64 and internal linking, no host
  check) and `src/cmd/internal/codesign/codesign.go` (identifier `a.out`, "no significance in ad-hoc
  signing"); issue #69212. https://github.com/golang/go/issues/42684,
  https://go.googlesource.com/go/+/HEAD/src/cmd/link/internal/ld/macho.go,
  https://go.googlesource.com/go/+/HEAD/src/cmd/internal/codesign/codesign.go
- P2 Apple, macOS Big Sur 11.0.1 Universal Apps release notes ("any executable must be signed
  before it's allowed to run … a simple ad-hoc signature is sufficient"; such binaries "cannot pass
  through Gatekeeper"). https://developer.apple.com/documentation/macos-release-notes/macos-big-sur-11_0_1-universal-apps-release-notes
- P3 Apple Developer Forums, Apple DTS ("Most Unix-y tools don't quarantine their downloads,
  including curl and scp"; Gatekeeper "usually only kicks in" for quarantined code), threads 666452
  and 706379; Apple's libarchive `tar/read.c` (quarantine propagated from the archive to each
  entry); Eclectic Light, "Who decides to quarantine files?" (2025-12-08).
  https://developer.apple.com/forums/thread/666452, https://developer.apple.com/forums/thread/706379,
  https://github.com/apple-oss-distributions/libarchive/blob/main/libarchive/tar/read.c
- P4 Apple developer documentation, `LSFileQuarantineEnabled`. https://developer.apple.com/documentation/bundleresources/information-property-list/lsfilequarantineenabled
- P5 Apple, "Notarizing macOS software before distribution" (Developer ID, hardened runtime).
  https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution
- P6 `launchctl(1)` (domains; `gui/<uid>`; the user domain "may exist independently of a logged-in
  user"; `print` "is NOT API in any sense at all"; `list` legacy) and `launchd.plist(5)`
  (`KeepAlive` keys OR-ed, `SuccessfulExit`, `Crashed`, `PathState`; `ThrottleInterval` default 10 s;
  `ProcessType`; `ExitTimeOut`; `StandardErrorPath`; `EnvironmentVariables`; `UserName` only in the
  system domain). https://keith.github.io/xcode-man-pages/launchctl.1.html,
  https://keith.github.io/xcode-man-pages/launchd.plist.5.html
- P7 Apple, Daemons and Services Programming Guide, "Creating Launch Daemons and Agents" (agents run
  only while the user is logged in; SIGTERM at logout); TN2083 (session types Aqua, StandardIO,
  Background, LoginWindow; Aqua the default); Apple DTS on `bootstrap gui/<uid>` from SSH, forum
  threads 765060 and 696859. https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html,
  https://developer.apple.com/library/archive/technotes/tn2083/_index.html,
  https://developer.apple.com/forums/thread/765060
- P8 Apple Support, automatic login is unavailable while FileVault is on. https://support.apple.com/en-us/102316
- P9 Apple Platform Security, FileVault (the data volume locked until password authentication; on
  Apple silicon with macOS 26 or later, unlock "over SSH after a restart if Remote Login is turned
  on"); `fdesetup(8)` (`authrestart`). https://support.apple.com/guide/security/sec8447f5049/web,
  https://keith.github.io/xcode-man-pages/fdesetup.8.html
- P10 `md5(1)` as shipped in macOS 15.2, listing `sha256sum` with GNU-compatible `-c` (presence on
  macOS 14 not verified). https://leancrew.com/all-this/man/man1/md5.html
- P11 Apple Developer Forums, Apple DTS on TCC: responsibility by "various heuristics"; Files and
  Folders prompts only in a GUI login session, otherwise denied by default; ad-hoc code cannot be
  recognised across versions; "basically no documentation for the TCC edge cases". Threads 678819,
  731504, 853725. https://developer.apple.com/forums/thread/678819,
  https://developer.apple.com/forums/thread/731504
- P12 Apple TN3179, "Understanding local network privacy". https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy
- P13 Apple Support, "Manage login items and background tasks" (the macOS 13 alert; attribution
  by team ID or bundle ID; `sfltool dumpbtm`); forum thread 712335. https://support.apple.com/guide/deployment/manage-login-items-background-tasks-mac-depdca572563/web
- P14 apple/container README (macOS 26 or later; Apple silicon; Apache-2.0) and releases (1.0.0
  2026-06-09, 1.7.1 2026-11-06). https://github.com/apple/container
- P15 apple/container docs: `docs/networking.md`, `docs/command-reference.md` (`-p
  [host-ip:]host-port:container-port`, since 0.3.0, PR #352), `docs/container-machine.md`; source
  `Sources/Services/ContainerAPIService/Client/Parser.swift` (`0.0.0.0` default) and
  `Sources/Services/RuntimeLinux/Server/RuntimeService.swift` (the forwarders); issue #1514 (the
  apiserver as a `gui/<uid>` LaunchAgent; Local Network privacy). https://github.com/apple/container/tree/main/docs
- P16 apple/containerization README (`vminitd`); apple/container issue #92 (systemd in a container).
  https://github.com/apple/containerization, https://github.com/apple/container/issues/92
- P17 GitHub Docs, "GitHub-hosted runners" and "Larger runners" (labels, M1 3 vCPU / 7 GB / 14 GB,
  no nested virtualization on arm64 macOS, Intel retirement after macOS 15); runner-images changelog
  (macOS 13 retired 2025-12; macOS 14 retirement 2026-11-02). https://docs.github.com/en/actions/reference/runners/github-hosted-runners
- P18 actions/runner-images: `images/macos/scripts/build/configure-autologin.sh`,
  `images/macos/macos-26-arm64-Readme.md` (Homebrew preinstalled); issue #10924 (Local Network
  privacy on macOS 15 and 26 runners). https://github.com/actions/runner-images
- P19 GitHub Docs, Actions runner pricing and limits (macOS USD 0.062/min, Linux USD 0.006/min;
  standard runners free for public repositories; 5 concurrent macOS jobs on Free/Pro/Team; the
  2026-01-01 price reduction). https://docs.github.com/en/billing/reference/actions-runner-pricing,
  https://docs.github.com/en/actions/reference/limits
- P20 Homebrew 5.0.0 release notes (`--no-quarantine` deprecated; casks failing Gatekeeper to be
  disabled). https://brew.sh/2025/11/12/homebrew-5.0.0/
- P21 LibreSSL 3.7.0 release notes (Ed25519 through EVP only from 3.7.0) and OpenBSD `openssl(1)`
  (no `pkeyutl -rawin`). The exact LibreSSL version in macOS 15 and 26 was not found in a primary
  source. https://ftp.openbsd.org/pub/OpenBSD/LibreSSL/libressl-3.7.0-relnotes.txt,
  https://man.openbsd.org/openssl.1
- P22 XNU `bsd/sys/un.h` (`char sun_path[104]`). https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/bsd/sys/un.h
