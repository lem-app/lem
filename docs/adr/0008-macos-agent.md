# ADR-0008: The agent on macOS (launchd)

- **Status:** Proposed, revision 1. Nothing here is accepted. §12 lists the owner's decisions.
- **Date:** 2026-11-29
- **Deciders:** project owner
- **Number:** the brief asked for `0007-macos-agent.md`. ADR-0007 is already taken by
  `0007-step-up-authentication.md` (accepted 2026-11-28), so this is ADR-0008.
- **Depends on:** ADR-0004 (§4.1.1 tmux server, §4.2 loopback guard, §11 privilege model, T35),
  ADR-0005 (§4 artifacts, §6 installer, §8 updates, §10 platforms, Q5).
- **Amends, if accepted:** ADR-0004 §4.1.1 and §11, and T35 ("`systemd --user` absent"
  becomes "no supported supervisor"). ADR-0005 §2.7, §4.1, §6.2, §6.3, §10 (the macOS row) and Q5's
  premise. §13 lists the exact edits.
- **Scope:** the agent `lem` on **Apple silicon** (darwin/arm64), installed per user by `install.sh`.
  No GUI app, no menu-bar item, no `.pkg`, no Homebrew formula. Intel Macs are out of scope (§12 Q2).

Evidence marks:

- **[V `path:line`]**: read in this tree at `fbda6b2` (`refactor/platform`).
- **[X]**: reproduced in a container for this ADR (§5).
- **[P n]**: a primary source in Appendix A, read 2026-11-29.
- **[A]**: assumed, not verified. Every [A] that matters is a task in phase 1's spike (§11, P1.1),
  settled on a real Mac or a GitHub macOS runner before the code that depends on it is written.

## 1. Context

- v0.1.0 ships `lem_V_linux_{amd64,arm64}.tar.gz` only [V `scripts/release/package.sh:128-178`].
  `install.sh` refuses anything but Linux [V `install.sh:130-136`], and so does the Go tarball
  selection [V `internal/release/release.go:120-126`].
- The agent runs as two `systemd --user` units, `lem-tmux.service` (the tmux server) and
  `lem-agent.service` [V `internal/agent/resources/internal/tmux/units/`]. ADR-0004 §4.1.1 and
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
   nothing quarantines the file (§3.3).
3. **Supervisor: launchd.** Two LaunchAgents in `~/Library/LaunchAgents`, `gg.lem.tmux` and
   `gg.lem.agent`, bootstrapped into `gui/<uid>`. They stand where the two systemd units stand.
4. **Lifetime, honestly:** the agent and every shell run while the user is logged in to the GUI.
   That includes a locked screen and fast user switching. Logout stops them, and so does a reboot
   until someone logs in. There is no per-user equivalent of linger. A headless Mac mini needs
   automatic login, so FileVault must be off, or a person who logs in after each reboot (§6.3).
5. **Smallest change:** the installer already reaches the system only through the interfaces
   `Systemd`, `Host` and `Runner` [V `internal/install/deps.go:39-84`], and the tmux provider takes
   its systemd check and boot ID as functions [V `internal/agent/resources/internal/tmux/provider.go:55-60`].
   macOS gets a launchd implementation of `Systemd`, a darwin `Host`, and darwin defaults for
   those functions, chosen once in `cmd/lem` by build tag. Three agent paths read Linux-only
   sources and need a darwin implementation: the account lookup, the listener table and the boot ID
   (§4.1).
6. **It cross-compiles today:** `GOOS=darwin GOARCH=arm64 go build ./cmd/lem` succeeds, and so do
   `go build ./...`, `go vet` and `go test -c` [X]. The binary would still **not run usefully**:
   `lem agent run` exits at start, because its account lookup fails (§5).
7. **Tests:** the darwin code sits behind the existing seams and is unit-tested in the Linux
   container lanes, with canned `launchctl` output and fake sysctl readers. The Linux lanes also
   cross-compile and vet for darwin. One GitHub-hosted `macos-15` arm64 lane runs the lifecycle
   natively: install, enrol against a native control plane, a terminal, an app, update, rollback,
   uninstall. Its minutes are free on the public repository (§9).
8. **Apple `container`** is not a way to run the agent. An app running in one can be published like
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
signing rule [P2]. The other is inferred: that Gatekeeper skips an unquarantined CLI binary rests
on Apple developer-support statements [P3], not on a formal specification. One run on a GitHub
`macos-15` runner confirms it, as P1.1(a): `xattr -l` shows no quarantine on the staged file, and
it runs from launchd with no prompt.

It changes in these cases:

- **The user downloads a tarball in a browser** and runs `lem install --from DIR`. Extraction with
  Archive Utility, or with `tar` from a quarantined archive, propagates the attribute, and Gatekeeper
  then blocks the ad-hoc binary ("cannot be opened because the developer cannot be verified").
  The documented workaround is `xattr -d com.apple.quarantine`. The release notes and
  `lem install --from` say so on darwin. This path is rare, and nothing official serves it.
- **A `.pkg` or `.dmg`.** Both are browser downloads, so they are quarantined. Each then needs a
  Developer ID certificate, a hardened-runtime signature and notarization: the Apple Developer
  Program [P5]. Out of scope (YAGNI).
- **Homebrew.** A cask is quarantined. Homebrew 5.0 deprecated `--no-quarantine` and will disable
  casks that fail Gatekeeper [P20]. A formula (a bottle) is probably not quarantined [A].
  Out of scope.
- **Apple tightens the rules** so that unquarantined ad-hoc code is refused (no announcement as of
  2026-11 [A]). The answer would then be Developer ID signing and notarization, the original Q5.
- **Privacy grants and identity.** With an ad-hoc signature, "the system can't tell that version
  N+1 … is the same as version N" [P11]. So any privacy grant to `lem` (TCC, Local Network) may be
  lost, or asked for again, on every update (§6.11). Background Items also attributes by team ID
  or bundle ID, which `lem` lacks [P13]. This is the cost of having no Apple account. It is a UX
  cost, not a security one, and §12 Q5 decides whether it is worth USD 99 a year.

## 4. Inventory: every place that assumes Linux or systemd

Verdicts: **P** portable as is; **D** needs a darwin implementation; **N/A** not applicable on
darwin (the code path is not taken or is replaced by its launchd counterpart). Build tags: the only
platform-tagged files on the agent side are `cmd/lem/flush_{linux,other}.go` and the imported
`internal/agent/streamtype/shell_platform_*.go` (`unix` and `windows` tags, already portable).

### 4.1 Agent runtime (`lem agent run`, the providers)

| Where | Assumes | Verdict and darwin answer |
|---|---|---|
| `internal/agent/resources/internal/tmux/cwd.go:95-112`, `:117-118` | Account from `getent passwd`, falling back to `/etc/passwd`, 7 fields | **D, blocking.** macOS has no `getent`, and `/etc/passwd` holds only system accounts: users live in Directory Services. `resources.New` fails, so **`lem agent run` exits 1 at start** [V `internal/agent/resources/manager.go:196-200`, `:211-215`]. Darwin: `id -P <uid>` (a 10-field master.passwd line) or `dscl /Search -read`; `os/user.LookupId` works without cgo on darwin [V GOROOT `os/user/cgo_lookup_syscall.go:1`] but has no shell field. Recommended: `id -P` [A, P1.1(e)] |
| `internal/agent/resources/internal/tmux/provider.go:103-113` (`SystemdUserRunning`), `:129-131` | A user manager: `$XDG_RUNTIME_DIR/systemd/private` | **D.** It exists so that a tmux server can never land in the agent's cgroup. The `-N` rule already guarantees that [V `runner.go:40-49`]. Darwin default: launchd is always the supervisor, so the check returns nil. Rename `Config.Systemd` to `Config.Supervisor`. The reason string becomes "no supported supervisor" |
| `provider.go:116-122` (`ReadBootID`) | `/proc/sys/kernel/random/boot_id` | **D.** `sysctl kern.bootsessionuuid` via `unix.Sysctl` [A, P1.1(f)]. An empty value only weakens "lost" detection, which already tolerates it [V `provider.go:276`] |
| `provider.go:93-99` (`DefaultSocket`) | `%t` = `$XDG_RUNTIME_DIR` | **D.** There is no `XDG_RUNTIME_DIR` on macOS. The socket path comes from the plist through `LEM_TMUX_SOCK` (§6.4). `manager.go:222-225` reads it |
| `units/lem-tmux.service`, `units/lem-agent.service` | systemd unit syntax | **N/A.** Replaced by two plist templates (§6.2) |
| `internal/agent/resources/internal/loopback/upstream.go:55-67`, `guard.go:83-86`, `:106-110`, `procnet.go:113-129`; `manager.go:171`, `:192` | Listener owner from `/proc/net/tcp{,6}` (ADR-0004 §4.2, a security control) | **D, blocking for apps.** Without `/proc/net/tcp` the resolver reports "listener table not readable", so **no app can be published** on darwin. Darwin: the `net.inet.tcp.pcblist_n` sysctl, which `netstat` reads without root. Its `xsocket_n` records carry `so_uid` [A, P1.1(g)]. It fills the same `Tables`, so `FindListener` and the guard are unchanged |
| `internal/agent/resources/manager.go:365-371` (`hostCapabilities`) | Linger is `/var/lib/systemd/linger/<user>` | **D (trivial).** On darwin `host.linger` is never set, which is the truth (§6.3). The provider name sent is `host`; the wire example says `systemd` [V `internal/protocol/wire/gen/main.go:377`] |
| `internal/agent/tlstrust/tlstrust.go:100`, `:113-140` (`ExportToSystemPool`) | Go reads `SSL_CERT_FILE` for the system pool | **D (documentation).** On darwin Go's system pool is the platform verifier and `SSL_CERT_FILE` is ignored [V GOROOT `crypto/x509/root_unix.go:1` excludes darwin; `root_darwin.go:129-131`]. Lem's own TLS clients still trust `ca.pem`, because the Go verifier falls back to added roots [V GOROOT `crypto/x509/verify.go:856-870`]. pion's `turns:` client does not. With a private CA on darwin, the user adds the CA to the login keychain; Lem prints the `security add-trusted-cert` command and never runs it (§6.10) |
| `cmd/lem/flush_other.go:16-24` | `tcflush` exists only for Linux | **D (small).** `flushInput` does nothing off Linux, so typed-ahead input could answer a prompt. Darwin: `unix.IoctlSetPointerInt(fd, unix.TIOCFLUSH, 1 /* FREAD */)`. `TIOCFLUSH` is in x/sys for darwin, `FREAD` is not [V x/sys v0.47.0 `zerrors_darwin_arm64.go:1505`] |
| `cmd/lem/agent.go:125` | `LEM_TMUX_BIN` from the unit | **P.** The plist sets it the same way |
| `cmd/lem/agent.go:72-94`, `:161-165` | Exit statuses 3 and 4 stop the restarts (`RestartPreventExitStatus`) | **D (supervisor).** launchd has no equivalent (§6.2). The checks already run before any network I/O, so a respawn is harmless. The plist's `ThrottleInterval` bounds it |
| `internal/agent/devstate/dir.go:42-53`, `resources/state/store.go:48`, `tlstrust.go:58` | XDG base directories | **P.** `~/.local/state/lem` and `~/.config/lem` work on macOS unchanged. The plist pins `XDG_*` unset (§6.4) |
| `internal/agent/streamtype/shell_platform_unix.go` (imported) | PTY via go-pty | **P.** Not on the terminal path, which is tmux. Untouched (patch ledger) |
| `cmd/lem/enroll.go:94-95` | `runtime.GOOS` as an OS hint | **P.** Sends `darwin`. The dashboard may want to display it as "macOS" (display only) |
| `cmd/lem/enroll.go:82` | Hint `systemctl --user enable --now lem-agent.service` | **D (text).** Darwin: "run lem install again" |
| `cmd/lem/main.go:26`, `:50`, `:52` | Help text: `--enable-linger`, `--disable-linger` | **D (text).** The flags are refused on darwin with the §6.3 explanation |

### 4.2 Installer, updater, uninstaller (`internal/install`, `cmd/lem/install.go`)

| Where | Assumes | Verdict and darwin answer |
|---|---|---|
| `internal/install/deps.go:39-68` (`Systemd`), `systemctl.go:29-243` (`cliSystemd`) | `systemctl --user`, `systemd-analyze`, `loginctl`, `systemd-run` | **D.** A `launchdSupervisor` implements the same interface (§6.1 has the mapping). The interface is systemd-shaped but sufficient. No rename is needed in phase 1 |
| `deps.go:79-84` (`Host`), `systemctl.go:246-266` (`ProcHost`) | `/proc/self/mountinfo`, `/proc/self/cgroup`, `/proc/<pid>/exe`, `/etc/os-release` | **D.** `darwinHost`: mounts from `getfsstat(2)` (`f_fstypename`); "inside Lem" from process ancestry via `kern.proc.pid` (`KinfoProc.Eproc.Ppid`) [V x/sys `syscall_darwin.go:502`, `ztypes_darwin_arm64.go:748`]; the executable from `kern.procargs2`; no OS release. Change two methods: `Mountinfo()` becomes `Mounts() []mount`, with the Linux parser moved into `ProcHost`; `SelfCgroup()` becomes `InsideLem() bool` (§6.1) |
| `cmd/lem/install.go:96`, `:98` | `install.NewSystemd`, `install.ProcHost{}` | **D.** The single seam: `supervisor_linux.go` and `supervisor_darwin.go` pick the implementations |
| `cmd/lem/install.go:67` (`envKeys`) | `XDG_RUNTIME_DIR` | **P.** It is absent on darwin and stays "" |
| `preflight.go:45-53` | `is-system-running`; `$XDG_RUNTIME_DIR/systemd/private` | **D.** Darwin: the user's `gui/<uid>` domain must exist. The test is the exit status of `launchctl print gui/<uid>`, with the output discarded because it is not API. `bootstrap gui/<uid>` works over SSH while the user is also logged in at the GUI [P7]. With no GUI login it refuses with §6.3's text [P1.1(b)] |
| `preflight.go:54-60`, `:90-109` (`compareEnv`) | The shell and the user manager must agree on HOME and XDG | **D.** launchd gives LaunchAgents no `XDG_*`. `Environment()` returns HOME plus `launchctl getenv` of those names, and the same comparison then refuses a shell that sets `XDG_STATE_HOME` or `XDG_CONFIG_HOME`. The hint changes: unset them for Lem |
| `preflight.go:113`, `:117-131`, `:149-195` | Network file systems by mountinfo type | **D.** The same check over `getfsstat`. Darwin types: `nfs`, `smbfs`, `afpfs`, `webdav`, `macfuse`, `osxfuse` [A] |
| `preflight.go:215-235` (`findTmux`) | tmux on `PATH` | **P.** On macOS tmux comes from Homebrew (`/opt/homebrew/bin`) or MacPorts (`/opt/local/bin`). `install.sh` adds both to the lookup `PATH` it passes (§6.9) |
| `preflight.go:238-262` (`packageHint`) | `/etc/os-release` package managers | **D (text).** "brew install tmux" |
| `preflight.go:284-303` (`insideLem`) | `/proc/self/cgroup` names the unit | **D.** Ancestry (above) reaches the PID of `gg.lem.tmux` or `gg.lem.agent` from `launchctl list` |
| `layout.go:63-73`, `:82-83` | Unit names `lem-{agent,tmux}.service`; `UnitDir` = `$XDG_CONFIG_HOME/systemd/user` | **D.** Per-OS names: `gg.lem.agent.plist`, `gg.lem.tmux.plist`; `UnitDir` = `~/Library/LaunchAgents`; new `RunDir` (§6.4) |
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
| `session.go`, `fsat.go`, `fetch.go`, `uninstall.go` (`unix.Openat`, `Fstatat`, `Renameat`, `Flock`, `O_NOFOLLOW`, …) | POSIX `*at` calls | **P.** They compile for darwin [X]. `O_NOFOLLOW` on a symlink gives `ELOOP` on macOS as on Linux [A, P1.1(h)]. APFS is case-insensitive by default; every fixed name the code computes is already distinct under case folding, and deletion still requires a recorded hash |

### 4.3 `install.sh`

| Where | Assumes | Verdict and darwin answer |
|---|---|---|
| `install.sh:130-136` | `uname -s` = Linux | **D.** Accept `Darwin` with `arm64`. Refuse `Darwin` with `x86_64` (§12 Q2), including Rosetta, where `sysctl -n sysctl.proc_translated` prints 1 |
| `install.sh:171-182` (`pkg_hint`) | `/etc/os-release` | **D (text).** "brew install …" |
| `install.sh:199` | `sha256sum` | **P** on the macOS 15 floor: the base system ships `sha256sum` with GNU-compatible output [P10]. `need`'s package hint becomes darwin text |
| `install.sh:200-207` | `tar`, `gzip`, `od`, `dd`, `awk`, `grep`, `sed`, `head` | **P.** BSD versions. The script uses only POSIX options plus `head -c`, which BSD `head` has. `wc -c`'s padding is already stripped [V `install.sh:259`] |
| `install.sh:209-216` | `systemctl --user is-system-running` | **D.** `launchctl print "gui/$(id -u)" >/dev/null 2>&1`, with §6.3's message |
| `install.sh:219-247` | OpenSSL ≥ 3.0, or `minisign` | **D.** `/usr/bin/openssl` on macOS is LibreSSL. Its `pkeyutl` has no `-rawin`, and BLAKE2b is probably absent, so it cannot verify at all [P21]. It already fails the "OpenSSL 3.0 or later" check, which is the right outcome. On darwin the verifier is `minisign` (`brew install minisign`), or an OpenSSL 3 that is first on `PATH`. tmux already requires Homebrew, so the prerequisite line is `brew install tmux minisign` |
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
| `internal/agent/resources/internal/tmuxtest/tmuxtest.go:177-182` | `/proc/<pid>/cmdline` | **D (test only).** Runs only on a macOS lane, so it needs a `ps` variant there |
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
| `GOOS=darwin GOARCH=arm64 go vet ./cmd/lem/... ./internal/agent/... ./internal/install/... ./internal/release/...` | exit 0, no findings |
| `GOOS=darwin GOARCH=arm64 go test -c` for `cmd/lem`, `internal/install`, `tmux`, `loopback`, `devstate`, `hostagent`, `streamtype`, `resources` | all compile |
| Release flags (`-trimpath -buildvcs=false -ldflags "-s -w -X …"`), built twice | identical SHA-256; ad-hoc, linker-signed (§3.1) |

Nothing fails at compile time, because every Linux dependency is a runtime read (`/proc`, `getent`)
or an exec (`systemctl`), not a syscall missing from darwin. The only build-tagged difference in
`cmd/lem` is `flush_linux.go` versus `flush_other.go` [X: `go list` per GOOS]. What would fail **at
run time** on a Mac:

1. `lem agent run` exits 1: "resources: no passwd entry for uid 501" (§4.1, the first row).
2. With that fixed: terminals report `unsupported` ("systemd --user not running") and apps report
   "listener table not readable". The agent would connect to the control plane and serve nothing.
3. `lem install` refuses at preflight: "no systemd user manager answers".
4. `install.sh` refuses: "Lem releases are for Linux only".

## 6. Design

### 6.1 Seams, and the launchd mapping of `Systemd`

There is an interface, and it is the right place. `internal/install` calls the system only through
`Systemd`, `Host`, `Runner`, `Prompter` and `Clock`, all injected [V `deps.go:35-98`,
`doc.go:16-22`]. `cmd/lem` builds them in one function [V `cmd/lem/install.go:81-107`]. The agent
side has `tmux.Config.Systemd`, `tmux.Config.BootID` [V `provider.go:55-60`],
`resources.Config.ProcRoot` and `TmuxSock` [V `manager.go:69-70`].

What is not behind an interface: the account lookup (a package function), the listener table (a
path, `ProcRoot`) and the `hostCapabilities` linger check. Each becomes a darwin file next to the
Linux one, `_darwin.go`/`_linux.go`, with no new interface.

The launchd implementation of `Systemd` (`internal/install/launchd.go`, all commands through the
injected `Runner`, labels from the unit names):

| Method | launchd | Notes |
|---|---|---|
| `IsSystemRunning` | exit status of `launchctl print gui/<uid>` (output discarded): 0 maps to "running", anything else to "offline" | The domain exists while the user is logged in at the GUI, whatever session the installer runs in [P6, P7, P1.1(b)] |
| `Environment` | `HOME` from the account; `XDG_*` from `launchctl getenv NAME` | Feeds the unchanged `compareEnv` |
| `DaemonReload` | no-op | launchd reads a plist only at bootstrap |
| `EnableNow(u)` | if the label has no row in `launchctl list`: `launchctl bootstrap gui/<uid> <plist>`; if already loaded: nothing | Never restarts a loaded tmux job, which would end every terminal. `enable`/`disable` are not used: they write launchd's override database outside HOME, and presence of the plist is "enabled" |
| `DisableNow(u)` | `launchctl bootout gui/<uid>/<label>` if loaded | The uninstaller then removes the plist |
| `Start(u)` | bootstrap if not loaded, else `launchctl kickstart gui/<uid>/<label>` | |
| `Stop(u)` | `launchctl bootout gui/<uid>/<label>` | SIGTERM, then SIGKILL after `ExitTimeOut` [P6]. Whether bootout waits for the exit: [A, P1.1(d)]. The implementation polls `launchctl list` until the job is gone |
| `Restart(u)` | `Stop` then bootstrap | Always re-reads the plist. The agent plist changes on every update (§6.2), so `kickstart -k` would run the old one |
| `ResetFailed(u)` | no-op | launchd never gives up on a job; `ThrottleInterval` only spaces the spawns |
| `Show(u)` | the row for the label in `launchctl list` (no argument): three tab-separated columns, PID (`-` if none), last exit status (negative: the signal), label | `ActiveState`: a PID gives "active"; a row without a PID gives "activating"; no row gives "inactive". `MainPID` = PID. `NRestarts` = 0, always. `ExecMainCode`/`Status` come from the status column. `launchctl print` is "NOT API in any sense at all", and `list` is a "legacy" subcommand with no promised format either [P6]. The table form is the narrowest, and the parser fails closed on anything else (a header that changed, a non-numeric column), so the result is "unhealthy", never a guess. The lane catches a format change before a release |
| `Verify(dir, paths)` | `plutil -lint` on each, then Go checks (§6.2) | `dir` unused |
| `Linger` | `false, nil` | |
| `SetLinger` | error: not applicable (never called on darwin) | |
| `RunTransient(name, argv)` | **not launchd:** spawn `argv` with `Setsid`, stdin `/dev/null`, output to `~/.local/state/lem/<name>.log` (the agent's log directory), then return | A process in its own session gets no SIGHUP when tmux exits, and launchd kills no process tree that is not its job's [A, P1.1(d)]. `reRun`'s hint becomes `tail -f <log>` instead of `journalctl` |

`Host` gets two changes so the darwin implementation does not have to fake Linux text formats.
`Mountinfo() []byte` becomes `Mounts() ([]mount, error)`; `parseMountinfo` moves into `ProcHost`
unchanged. `SelfCgroup() []byte` becomes `InsideLem() bool`, with the cgroup parsing moving into
`ProcHost`. That is about 40 lines moved, and the existing tests keep passing against `ProcHost`'s
parsers. `Exe(pid)` on darwin reads `kern.procargs2`: an `argc` word, then the executable path as
passed to `execve` [A, P1.1(i)]. §6.2 makes that path the versioned binary, so no resolution is needed.

### 6.2 The two LaunchAgents and their templates

Labels: `gg.lem.tmux` and `gg.lem.agent` (reverse DNS of lem.gg). Files:
`~/Library/LaunchAgents/gg.lem.{tmux,agent}.plist`. Both are rendered from signed templates in the
darwin tarball's `units/`, by the same "old binary renders the new release's data" rule as ADR-0005
§8.1.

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

`units/gg.lem.agent.plist` (template):

```xml
<dict>
  <key>Label</key><string>gg.lem.agent</string>
  <key>ProgramArguments</key>
  <array><string>@LEM_BIN@</string><string>agent</string><string>run</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>LEM_TMUX_BIN</key><string>@TMUX_BIN@</string>
    <key>LEM_TMUX_SOCK</key><string>@TMUX_SOCK@</string>
    <key>LEM_LOG_FILE</key><string>@AGENT_LOG@</string>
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
  signal is respawned, exit 0 is not [P6].
- **The start limit (S-05)** and **`RestartPreventExitStatus=3 4`** have no launchd equivalent
  [P6]. (`KeepAlive`'s keys are OR-ed [P6]; a `PathState` on the `revoked` marker could only add
  reasons to run, never remove one.) launchd respawns forever, at most once per `ThrottleInterval`
  (30 s here; the default is 10 s) [P6]. That is safe. A revoked agent and a newer-schema agent both exit before any network
  I/O or write [V `cmd/lem/agent.go:72-94`], so the respawn costs one log line per 30 s. The
  health check (§6.7) needs no start limit: it fails a crash-looping release when the PID keeps
  changing. §12 Q4 asks whether the agent should instead stop itself for good on revocation.
- **`Wants=`/`After=lem-tmux.service` without `PartOf=`**: launchd has no ordering between jobs,
  and none is needed. The agent tolerates an absent tmux server ("unavailable") and never starts
  one [V `provider.go:16-21`]. The two jobs are independent: bootout of the agent leaves tmux and
  every shell running (ADR-0004 T4).
- **`NoNewPrivileges=yes`** (agent only) has no launchd key. The agent never executes setuid
  programs; the residual is recorded in §13's ADR-0004 edit.
- **`RuntimeDirectory=`**: launchd creates no directories. The installer creates `RunDir` (§6.4).
- **`ProcessType`**: `Interactive` for the tmux server, so the user's shells and builds run
  without background throttling. `Standard` for the agent [P6, A].
- **`LimitLoadToSessionType` `Aqua`**: the jobs load only into a GUI login session, which is what
  §6.3 promises. That is also launchd's default for `~/Library/LaunchAgents` [P7].
- **Logs**: no `StandardOutPath` or `StandardErrorPath`, because launchd never rotates them [P6].
  The agent opens `LEM_LOG_FILE` itself as its first act and `dup2`s it onto fds 1 and 2, so Go
  panics land there too. It renames the file to `agent.log.1` past 8 MiB, at start and hourly. The
  tmux server writes nothing worth keeping.

**Placeholders, frozen at the first darwin release.** Each of `@LEM_BIN@`, `@TMUX_BIN@`,
`@TMUX_SOCK@`, `@TMUX_CONF@` and `@AGENT_LOG@` may appear only as the **entire text content** of a
`<string>` element. It is rendered XML-escaped (`&`, `<`, `>`), and a value holding a control
character is refused. Any other `@NAME@`, a placeholder anywhere else, or one in `tmux.conf`,
refuses the template. This is the plist analogue of ADR-0005 §8.1. Verification before anything
switches: `plutil -lint`, then Go decodes each plist (`encoding/xml`, the plist DTD's subset) and
checks that `Label` is the expected one, that `ProgramArguments[0]` is an absolute path to an
existing executable, and that no `@…@` remains (R-13's darwin case).

**`@LEM_BIN@` is the versioned binary**, `~/.local/lib/lem/V/lem`, not `current/lem` as on Linux.
Every update re-renders and re-bootstraps the agent plist anyway (launchd re-reads only at
bootstrap). With the version in the plist, the running PID's `kern.procargs2` path names `V`
directly, and the health check needs no symlink resolution of another process's executable. The
`current` link still exists, for `~/.local/bin/lem` and for `lem status`.

### 6.3 Lifetime: what replaces linger

The honest answer: **nothing does, for a per-user install.**

- A LaunchAgent in `~/Library/LaunchAgents` loads when the user logs in to the GUI. Agents run
  "only while that user is logged in", and logout sends them SIGTERM [P7]. A locked screen, a
  sleeping display and fast user switching keep the session, so the agent and shells keep running.
- A logout or a reboot stops the agent and **ends every terminal**, which on Linux only happens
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
    automatic login while FileVault is on [P8]. After a reboot the Mac then logs in, and the agent
    starts.
  - With FileVault on, the data volume stays locked after any reboot (a power cut, a macOS update)
    until a password unlocks it [P9]. LaunchAgents and LaunchDaemons live on that volume, so
    nothing of Lem runs. If the Mac is reachable only through Lem, someone must be present with a
    keyboard. On Apple silicon with **macOS 26 or later**, FileVault "can be unlocked over SSH
    after a restart if Remote Login is turned on" [P9]. That unlocks the disk, but no GUI login
    follows, so the agent still waits for one, unless automatic login is on. `sudo fdesetup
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
| Units | `$XDG_CONFIG_HOME/systemd/user/lem-{agent,tmux}.service` | `~/Library/LaunchAgents/gg.lem.{agent,tmux}.plist` |
| `tmux.conf`, `ca.pem` | `$XDG_CONFIG_HOME/lem/` | `~/.config/lem/` (XDG unset, §4.2) |
| Agent state | `$XDG_STATE_HOME/lem/` | `~/.local/state/lem/` |
| Agent log | journald | `~/.local/state/lem/agent.log` (+ `.1`), owned by the agent, kept by uninstall like the rest of the state directory |
| tmux socket | `%t/lem-tmux/tmux.sock` (tmpfs, `RuntimeDirectory=`) | `~/.local/lib/lem/run/tmux.sock`. `run/` is 0700, created and recorded by the installer. Not `$TMPDIR` or `/tmp`: macOS deletes files there that go unaccessed for days [A], which would cut Lem off from a live tmux server |

Socket path length: `sun_path` is 104 bytes on macOS [P22]. `/Users/<name>/.local/lib/lem/run/tmux.sock`
is 38 bytes plus the name. The installer refuses when the result exceeds 100 bytes. After a reboot
the stale socket file is still there, and tmux replaces it when the server starts [A, P1.1(j)].

### 6.5 Terminals

**tmux under launchd.** It is the same provider and the same Lem-only `tmux.conf`, with `tmux -D` in
the foreground as the job's process. The agent's every command carries `-N` and `-S`
[V `runner.go:40-49`], so the agent still never starts a server. A different supervision, such as the
agent holding PTYs itself, is rejected: shells would die with every agent update, which ADR-0004 T4
forbids, and it is exactly the setsid fallback ADR-0004 §14 rejected.

Differences from Linux:

- **Environment.** The tmux job gets launchd's minimal environment (`PATH=/usr/bin:/bin:/usr/sbin:/sbin`,
  `HOME`, `USER`, `SHELL`, `TMPDIR`) [P6]. The shells are login shells, as on Linux
  (ADR-0004 §4.1.1). zsh's `/etc/zprofile` runs `path_helper`, and the user's `~/.zprofile` normally
  adds Homebrew (`brew shellenv`). `LC_CTYPE=UTF-8` is set in the plist; the user's locale comes
  from their profile [A].
- **Account.** Login shell and home come from `id -P` (§4.1). `ResolveCwd`'s rules are unchanged.
- **Boot ID.** `kern.bootsessionuuid` (§4.1).
- **Privacy (TCC).** A shell in a Lem terminal is a descendant of the tmux job. Which process
  macOS holds "responsible" for its file access is decided by "various heuristics", and Apple says
  there is "basically no documentation for the TCC edge cases" [P11]. The likely answer is tmux,
  the job's executable [A]. The job runs in a GUI login session, where Files and Folders prompts
  can appear; outside one, "the operation is denied by default" (EPERM) [P11]. Reading
  `~/Documents`, `~/Desktop`, `~/Downloads`, iCloud Drive or external volumes may therefore prompt
  on the Mac's screen, where the remote user cannot answer, or fail with "Operation not permitted".
  The user then grants tmux Full Disk Access in System Settings, as sshd needs it for remote users.
  A grant to an ad-hoc-signed binary does not survive a new version [P11], so a Homebrew upgrade of
  tmux may need it again. `lem install` prints this. The spike measures what actually happens
  (P1.1(k)). Lem does not try to work around TCC.
- **Inside Lem** (for `uninstall` and `update --restart-terminals`): by process ancestry (§6.1).

### 6.6 Apps

The loopback resolver and the dial-time guard are unchanged (ADR-0004 §4.2). Only the listener
table is new: `net.inet.tcp.pcblist_n` gives every TCP PCB with its local address, port, state and
`so_uid`. It fills `Tables{TCP, TCP6}` as `/proc/net/tcp{,6}` does, so `FindListener`, with its
precedence and ambiguity rules, carries over untouched. The struct layouts (`xinpcb_n`, `xsocket_n`,
`xtcpcb_n`) come from XNU's public headers. They are not formal API, so a layout check
(record lengths, `xig_len`) fails closed, as "listener check failed" [A, P1.1(g)].

**This is a security control, so its test comes first.** `[secure]`/`SECURE:` on the macOS lane: a
second local user (created with `sudo sysadminctl` on the runner) listens on the app's port, and the
dial must be refused `foreign_listener`. The test is run before the darwin table reader exists, so
it is seen failing.

macOS 15's Local Network privacy covers broadcast-capable interfaces, so loopback is outside it
and app proxying is unaffected [P12; loopback inferred from the definition].
It does apply to the agent's LAN connections, meaning WebRTC host candidates to a peer on the same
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
7. `EnableNow(gg.lem.agent)` and the health check.
8. The linger step: the §6.3 text, no question.

**Health** (ADR-0005 §8.4), within 60 s:

- the `launchctl list` row for `gg.lem.agent` shows a PID, and `kern.procargs2` of that PID is `V/lem`;
- the PID is unchanged for 20 s (this replaces `NRestarts`: a respawn is a new PID);
- if the old agent was connected, the new one is connected, by `status.json`'s `pid` equal to
  that PID. That rule is unchanged.

A revoked exit is last exit status 3 with no PID: reported, not rolled back. "Failed and not
restarting" does not exist under launchd. A crash loop is caught by PID churn and fails at 60 s.

**`lem update`**: the same sequence. "Rename the rendered units into place and daemon-reload; restart
`lem-agent.service`" becomes "place `gg.lem.agent.plist` (with `V/lem`); bootout `gg.lem.agent`;
bootstrap it". A changed tmux plist or `tmux.conf` is placed and **not** loaded: launchd uses it at
the next login, or at once with `--restart-terminals` (bootout and bootstrap `gg.lem.tmux`, which
ends every terminal, after the same `yes`). That matches §8.5's "terminal server restart pending".

**Rollback** (ADR-0005 §8.4): (1) bootout `gg.lem.agent`; (2) the floor, read from disk; (3) mark V
failed and switch `current` back; (4) re-render the **previous** version's plist template, which
names `previous/lem`'s real path; (5) bootstrap and health-check. `reset-failed` is not needed.

**Uninstall** (ADR-0005 §6.8): bootout both jobs (the confirmation says it ends every terminal); then
the computed delete set, with the two plist names in `~/Library/LaunchAgents` (only if "ours" by
recorded hash), `run/tmux.sock` only if it is a socket, and `run/` if empty and recorded. The Login
Items entry disappears with the plist [A, P13]. Inside a Lem terminal it re-runs detached (§6.1).
The state directory is kept; `--purge-state` renames it, as on Linux.

### 6.8 `lem status`

It reads what it reads on Linux: `install.json`, `current`/`previous`, the enrollment, `status.json`.
On darwin it adds:

- the `launchctl list` rows for both labels: loaded or not, PID, last exit status (read only);
- `Host.Exe` (§6.1) for the interrupted-update check [V `status.go:57-61`];
- one line: "runs while you are logged in to this Mac (macOS has no linger)";
- where the agent log is (`~/.local/state/lem/agent.log`).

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
  the toggle is [P13]. Items are attributed by team ID or bundle ID, and `lem` has neither. The
  entry may read "a.out" (the linker's identifier) or the binary's name [A, P1.1(m)]. If it reads
  "a.out", the release build re-signs ad hoc with the identifier `gg.lem.lem`. That needs a
  Linux-side signer such as `rcodesign` in the pinned image, and its output must stay
  reproducible (§12 Q9).
- **Local Network** (macOS 15 and later). The exemption for launchd daemons "doesn't apply to
  launchd agents"; CLI tools run from Terminal or SSH are allowed automatically [P12]. In scope are
  all multicast and `.local` traffic, and unicast to addresses on the LAN. Routed Internet
  traffic is out of scope [P12]. So the agent's WebRTC host candidates toward a peer on the same
  LAN, and any mDNS, may raise an alert attributed to `lem`, be denied while the alert is pending,
  or never be offered [P12, P18 #10924]. Denied, ICE falls back to server-reflexive or TURN
  candidates, which go over the Internet. That is degraded, not broken. Apple tracks the grant by
  code signature and executable UUID and calls ad-hoc signing unreliable for it [P12], so the
  question may come back after every update (P1.1(l)).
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

**(a) Can a native macOS agent publish an app running in such a container like any localhost app?
Yes, with one condition.**

- `container run -p 127.0.0.1:8080:80 …` publishes the port on the host's loopback (since 0.3.0)
  [P15]. The host-side socket is held by the per-container helper `container-runtime-linux`, which
  runs as the user under the user's `container-apiserver` LaunchAgent [P15].
- So the listener's UID is the user's, and Lem's loopback guard admits it under the default pin, like
  any app the user runs. The agent cannot tell, and does not need to.
- **The condition:** `-p 8080:80` with no host address binds `0.0.0.0` [P15]. Lem would still publish
  it, because a wildcard listener on the port matches `FindListener`'s second precedence level, but
  the app is then also exposed on the LAN. The docs say to pass `127.0.0.1:`.
- The container's own address (vmnet, `192.168.64.x`) is not loopback, and Lem's `loopback`
  upstream refuses anything but `127.0.0.1` and `::1` (ADR-0004 §4.2). It is not a way in.

**(b) Is running the Linux agent inside one a sensible shortcut? No.**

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
  `go test -c` on the agent and installer packages (§5). This takes seconds and stops Linux-only code
  from creeping back.
- **Unit tests of the darwin logic, built for linux:** the parsers and the mappings go in files
  without a build tag (`launchd.go`, `plist_render.go`, `pcblist.go`, `passwd_bsd.go`). Only the
  thin readers that call sysctls or exec go in `_darwin.go` files. So the Linux lane tests:
  - `launchdSupervisor` against canned `launchctl list`/`print`/`getenv` output and exit
    codes, with a fake `Runner`: every method of the table in §6.1, including "EnableNow on a loaded
    tmux job does nothing" (it ends terminals otherwise);
  - the plist renderer: each placeholder context, escaping, refusal of every misplaced token, and
    R-13's darwin case over the real templates;
  - `parsePcblist` over recorded `pcblist_n` buffers (captured once on the runner, P1.1(g)) and over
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
can `launchctl bootstrap gui/$(id -u)` is not documented [A]: **P1.1(a) settles it first, and the
lane design depends on it.** Homebrew is preinstalled; tmux and minisign are `brew install`ed with
pinned versions.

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
no GUI login, so it has no `gui/<uid>` domain and could test nothing real. The lane therefore runs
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
8. Upload logs: `agent.log`, `launchctl list`, `log show --predicate 'subsystem == "com.apple.xpc.launchd"' --last 15m`.

Not covered by the lane: logout and reboot (not possible in a job), TCC prompts (the runner image
pre-grants some permissions [A]), and the Local Network prompt. Those are a manual checklist run once
per macOS major version on a real Mac, recorded in `docs/release/`.

## 10. Risks

- **launchd semantics are less documented than systemd's.** Bootout's synchrony, the `list` format, and
  the gui domain from a CI job are assumptions; the spike checks each, and the code is written after it.
- **`pcblist_n` is not formal API.** A macOS release could change it. The guard then fails closed
  (apps unavailable, not unguarded), and the lane catches it before a release.
- **TCC and Local Network** could make terminals or LAN connections worse than "degraded". That is
  measured in the spike; if it is bad, §12 Q5 decides whether a Developer ID signature is worth it.
- **No linger:** a Mac reachable only through Lem is one reboot away from unreachable. The installer
  says so up front.

## 11. Phases and sizes

Sizes in engineer-days for one implementer who knows this codebase. S ≤ 1, M 2-4, L 5-10.

**Phase 1: the smallest useful thing.** The agent runs under launchd, enrols, serves an app and a
terminal, and is installed by `install.sh`. About 15-20 days.

| # | Task | Size |
|---|---|---|
| P1.1 | **Spike on a `macos-15` runner** (a throwaway workflow, no product code) settling the [A]s: (a) `bootstrap gui/$(id -u)` from a job, no quarantine on curl-fetched files; (b) `launchctl print gui/<uid>` exit status with and without a GUI login; (c) LibreSSL's version and verdict, `sha256sum` output; (d) bootout synchrony and kill scope, setsid survival; (e) `id -P <uid>` output; (f) `kern.bootsessionuuid`; (g) `pcblist_n` layout, with a recorded buffer for tests; (h) `O_NOFOLLOW` errno; (i) `kern.procargs2` path; (j) tmux replacing a stale socket; (k) TCC behaviour for a shell under the tmux job; (l) Local Network behaviour for a LaunchAgent, and across a binary change; (m) what Login Items shows for the ad-hoc binary; (n) the `launchctl list` table format | M |
| P1.2 | Agent: `LookupAccount` (darwin), `ReadBootID`, `Supervisor` check, `LEM_TMUX_SOCK`, `hostCapabilities`, `flushInput`, log file with `dup2` and rotation | M |
| P1.3 | Agent: `pcblist_n` listener table, failing-first `SECURE:` test (§6.6) | M |
| P1.4 | Installer: `launchdSupervisor`, `darwinHost`, the `Host` method changes, per-OS layout and names, `run/`, `cmd/lem` seam by build tag | L |
| P1.5 | Plist templates, renderer, verifier, R-13 darwin case; per-GOOS allowlist; `TarballName(goos, arch)` | M |
| P1.6 | `install.sh` darwin path and its cases; `package.sh` darwin tarball, licences | M |
| P1.7 | Linux lane: darwin cross-compile, vet, `go test -c` in `scripts/go-test.sh` | S |
| P1.8 | Docs: README prerequisites (`brew install tmux minisign`), §6.3's lifetime text, Apple `container` note | S |

At the end of phase 1, `lem install` and a plain `lem uninstall` (bootout and the delete set) work
on darwin. `lem update` refuses on darwin with "not yet supported: reinstall", and a manual
checklist stands in for a CI lane. **No release carries the darwin tarball before phase 3 lands.**
Once published, the darwin allowlist and placeholders are frozen, and they should be frozen only
after the lane has exercised an update.

**Phase 2: update, rollback, uninstall parity.** About 6-9 days.

| # | Task | Size |
|---|---|---|
| P2.1 | Health check on launchd (PID stability, `procargs2`, exit status 3) | M |
| P2.2 | Update and rollback sequences with plist re-render and re-bootstrap; `--restart-terminals` | M |
| P2.3 | `insideLem` by ancestry, detached re-run, uninstall's delete set with plists and the socket | S-M |
| P2.4 | `lem status` darwin lines | S |
| P2.5 | The launchd-semantics fake in `installtest`, and the flows over it | M |

**Phase 3: CI lane.** About 5-8 days.

| # | Task | Size |
|---|---|---|
| P3.1 | The macOS guard (`e2e/macos/entry.sh`) and its refusal tests (G-1 analogue) | S |
| P3.2 | Native builds of `lem-control`, `fakeoidc`, probe for darwin; a local https release server | M |
| P3.3 | `macos.yml`: the §9.2 lifecycle, logs uploaded, no `continue-on-error` | M |
| P3.4 | `release-verify.yml` macOS job (R-10 for the darwin tarball) | S |

Phase total: about 26-37 engineer-days, with the spike's findings as the main uncertainty.

## 12. Open questions for the owner

1. **macOS floor.** *Default:* macOS 15 (Sequoia) and later, tested on `macos-15`, with `macos-26`
   added when 15 retires. *If 14:* no CI runner exists any more (`macos-14` is retired), so it would
   be "best effort".
2. **Intel Macs.** *Default:* no. The build is free (it compiles [X]), but testing is not: Intel
   runners are being retired (Fall 2027) [P17], and a second tarball adds a frozen allowlist row and a
   lane. *If yes:* `lem_V_darwin_amd64.tar.gz`, `install.sh` accepts `x86_64`, the lane runs on
   `macos-15-intel` too.
3. **Running with nobody logged in** (a system LaunchDaemon with `UserName`, installed with sudo).
   *Default:* not supported; the docs explain automatic login and FileVault. *If supported:* an
   ADR-0005 §6.6 exception (printing a `sudo` command, as linger does on distributions that refuse
   it), a second plist pair, and terminals without the login keychain.
4. **Revoked agent under launchd.** *Default:* keep exit status 3 and let launchd respawn every 30 s.
   Each respawn exits before any network I/O. *If the noise matters:* the agent, on revocation,
   also runs `launchctl bootout` on its own label so it stays down until `lem install`. That is
   an agent acting on its supervisor, which Linux does not need.
5. **Developer ID signing later?** *Default:* no Apple account; ad-hoc only (§3). *Revisit if* the
   spike shows TCC or Local Network grants resetting on every update in a way users cannot live with,
   or if a `.pkg` is ever wanted. Either way it is the USD 99/year program plus notarization in the
   release ceremony.
6. **The macOS lane runs the installer as the runner user** (§9.2), not as a throwaway user, because
   only the logged-in user has a `gui/<uid>` domain. *Default:* accept, with the guard requiring a
   GitHub-hosted VM, a boot-bound marker and the run ID. *If not accepted:* the lane can test only a
   `user/<uid>` domain, which is not what users get.
7. **When the lane runs.** *Default:* trunk pushes and PRs touching darwin-relevant paths. *If every
   PR:* free on the public repo, but it adds 15-20 minutes and uses one of five macOS slots.
8. **`gg.lem` as the launchd label prefix.** *Default:* yes (lem.gg is the project's domain). It is
   frozen at the first darwin release, like the systemd unit names.
9. **The ad-hoc identifier.** *Default:* keep the Go linker's `a.out` unless the spike shows it in
   the Login Items pane. *If it shows:* re-sign ad hoc as `gg.lem.lem` in the release build with a
   pinned `rcodesign`, which is one more pinned tool and one more reproducibility check (R-08).

## 13. Edits to other ADRs, if accepted

- **ADR-0004 §4.1.1:** "`systemd --user` is required" becomes "a supported supervisor is required:
  `systemd --user` on Linux, launchd (`gui/<uid>`) on macOS (ADR-0008)". The unit bullets gain the
  plist equivalents of §6.2. **§11:** "Linger" gains "macOS: no equivalent; the agent and shells run
  while the user is logged in (ADR-0008 §6.3)". It also records that the macOS agent job has no
  `NoNewPrivileges`. **T35:** "or no supported supervisor".
- **ADR-0005 §2.7 and §10:** the macOS row becomes "Yes (arm64, macOS 15+, from release N), with a
  GUI login; see ADR-0008". The notarization note is removed with §3's reasoning. **§4.1:** add
  `lem_V_darwin_arm64.tar.gz`. **§6.2-6.3:** the darwin checks of §6.9 and §6.7. **§11.1:** the macOS
  guard and the Q6 exception. **Q5:** the premise "notarization is required" is superseded by
  ADR-0008 §3.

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
