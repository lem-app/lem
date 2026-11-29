# ADR-0005: Agent installation, releases and updates

- **Status:** Proposed, revision 3. It answers `adr-0005-1.md` and `adr-0005-2.md`; Appendix B lists
  what changed for each finding.
- **Date:** 2026-11-28
- **Deciders:** project owner
- **Depends on:** ADR-0001 (defect 8: the installer does not verify signatures), ADR-0002 (enrollment,
  `cp_origin`, TLS trust), ADR-0004 (units, persisted state, privilege model, wire versions)
- **Settled, not revisited here** ([`PLAN.md`](../reorientation/PLAN.md) decision 9, ADR-0004 §11):
  linger only after explicit consent; the same local user is the owner on the local socket; tmux
  prefix and copy-mode stay enabled; `systemd --user` is required for terminals, with no fallback
  (ADR-0004 §15 Q2).

Evidence marks, as in ADR-0002 and ADR-0004:

- **[V `path:line`]**: verified by reading this repository at `06a6ad8`.
- **[W n]**: checked on the web on 2026-11-28; sources in Appendix A.
- **[A]**: assumed; each [A] that matters has a test (§11) or is settled in the installer spike.

## 1. Context

Nothing is released or signed today, and no code places the units:

- The unit templates are embedded in the agent for "the installer" to render
  [V `internal/agent/resources/internal/tmux/units.go:19-29`]. `e2e/userd` models only
  `ExecStart`, `RuntimeDirectory`, `Restart`, `RestartSec` and `RestartPreventExitStatus`
  [V `e2e/userd/main.go:16-34`]; the rest has never run under a real user manager (PLAN, P2 row).
- Upstream's `install.sh` and release endpoints were never imported or were deleted
  [V `docs/fork/UPSTREAM.md:273-274`]: ADR-0001 defect 8 is a design to write. `lem-control` has no
  version; `lem` takes one from `-X main.version` [V `cmd/lem/main.go:35-36`].
- **Every persisted agent file is decoded strictly.** `enrollment.json` rejects unknown members and
  any schema but its own [V `internal/agent/devstate/enrollment.go:73-74,120-121`] and is rewritten
  on every continuity-token rotation [V `internal/agent/hostagent/control.go:205-210`]. `state.json`
  tolerates a newer schema (degraded, never rewritten) but treats an unknown member as corruption:
  renamed aside and replaced by an empty state [V `internal/agent/resources/state/store.go:126-145`].
  `status.json` is strict too [V `internal/agent/devstate/status.go:63`]. Rollback therefore needs a
  format rule (§8.3).
- The agent reads `LEM_CA_FILE` [V `internal/agent/tlstrust/tlstrust.go:31-34`] and `LEM_TMUX_BIN`
  [V `cmd/lem/agent.go:109`], which no unit sets, while `lem-tmux.service` runs an absolute
  `@TMUX_BIN@` [V `units/lem-tmux.service:20`].
- The control-plane store refuses a database written by a newer binary
  [V `internal/cp/store/migrations.go:206-247`], so a control-plane downgrade after a migration needs
  a backup (§9).

An earlier installer test in this project destroyed data in a developer's real `HOME`, and that
installer's uninstall then turned out to delete a directory it had not verified as its own. Hence
the containment rules (§11.1) and the bookkeeping rules (§6.5, §6.8).

## 2. Decision (summary)

1. **Artifacts:** agent tarballs (Linux amd64, arm64), a source tarball, one signed manifest;
   control-plane artifacts are Q7. SemVer; until 1.0 both sides keep every wire version since v0.1.0.
2. **Hosting:** GitHub Releases on the public `lem-app/lem`, immutable releases and tag rulesets on.
3. **Signing:** one pinned minisign key with an encrypted offline backup. The maintainer builds the
   commit SHA in pinned containers, signs and publishes; CI rebuilds read-only and compares.
4. **Installer:** `lem install|update|uninstall` in the verified binary; `install.sh` only fetches,
   verifies and runs it, and protects a first install only if the script came by a trusted path (§3).
   User-level only. Write-ahead bookkeeping; uninstall deletes only code-computed paths; purge renames.
5. **Enrollment:** hand-off to `lem enroll`; the agent starts only once enrollment is confirmed. The
   control plane is chosen explicitly, pinned, and never an update source.
6. **Updates:** manual. The running binary verifies, stages, renders the unit templates the signed
   tarball carries, health-checks and rolls back, with downgrade refusal, a persisted-format rule and
   a rollback floor read from disk after the agent is stopped. No auto-update.
7. **Platforms:** Linux with a user manager, tmux ≥ 3.2, OpenSSL ≥ 3.0 for the bootstrap; network
   homes refused; WSL2 best effort.
8. **Tests:** a failing-without-it test per control; installer runs only in a purpose-built image or
   a disposable CI VM, behind a guard that also protects a developer machine.

## 3. Threats

| Adversary | Can | Cannot (control) | Residual |
|---|---|---|---|
| Party able to alter bytes on the path of the **first** `install.sh` fetch: a compromised GitHub CDN edge, a TLS-inspecting proxy, a mis-issued certificate | Serve a script that skips verification | — | **Full code execution as the user on a first install.** The first install is authenticated by TLS plus the GitHub account's integrity. `install.sh`'s minisign check helps only when the script came by a trusted path: a copy reviewed once and reused, a script fetched from a pinned commit, or one checked against `install.sh.minisig` |
| The same party, against release assets only (a mirror, `--from DIR`, an asset CDN), or against any **update** | Withhold releases; serve an older signed release | Make a verified `install.sh` or the running binary accept unsigned or altered bytes (§5.3) | Freeze. An older signed release on a first install (§6.2 prints version and date). Updates refuse it (§8.2) |
| Compromised maintainer GitHub account | Change `install.sh`, README and release notes (notes stay editable on immutable releases [W 3]); delete the newest release, so `latest` moves back for first installs and updates freeze; create releases | Sign a release; alter a published release's assets. (Rulesets do not stop it: an admin can edit them) | First installs that fetch the altered `install.sh`. **No key-publication channel outside the GitHub account exists yet** (Q3); every place the key is published sits behind the same account |
| Compromised maintainer machine (it builds, holds the `gh` token and, while signing, the decrypted key) | Everything: sign and publish anything | — | **No control.** Q1's hardware-key option would keep the key, though not the builds, out of its reach |
| Compromised CI, action or npm package | Run with a read-only token (§5.4) | Sign; publish; move a tag (rulesets bind CI); push to protected branches | None: CI is not in the trust path. A malicious **commit** builds faithfully; review is the control |
| Stolen signing key | Sign a release | Deliver it without one of the positions above | Agents that have not updated past the rotation (§5.5) accept it. GitHub's attestation log shows forgeries only to someone who looks (forensic, not detection) |
| Compromised control plane | Owner authority (ADR-0002 §3), including replacing the binary through a terminal | Replace it through any update channel: updates never come from the CP (§7) | As ADR-0002 states |
| Same local UID | Anything (ADR-0004 §10), including the rollback floor | — | Out of scope |

## 4. Artifacts, versions, compatibility

### 4.1 What v0.1.0 contains

| Asset | Contents |
|---|---|
| `lem_V_linux_{amd64,arm64}.tar.gz` | `lem`; `units/` (`lem-agent.service`, `lem-tmux.service`, `tmux.conf`: the same files the binary embeds, R-13); `LICENSE`; `THIRD_PARTY_NOTICES.md`; `licenses/`; `SOURCE` (commit and source asset name) |
| `lem-V-src.tar.gz` | `git archive` of the commit plus `go mod vendor`: the tree the official binaries are built from (§4.3) |
| `lem-release.txt`, `.minisig` | The manifest (§5.2) and its signature |
| `install.sh`, `install.sh.minisig` | The bootstrap of this release, so a cautious user can check the script with `minisign` |

With Q7's default, `lem-control_V_linux_amd64.tar.gz` (`bin/lem-control`, `share/dashboard/`,
`share/runtime/`, licences including npm's) is added; the dashboard stays files, as `dashboard_dir`
expects [V `internal/cp/config/config.go:112-117`], since embedding adds nothing the signature lacks.

### 4.2 Versions and compatibility

- SemVer 2.0 tags `vX.Y.Z`; `-rc.N` prereleases are signed alike and chosen only when named.
  `lem version` and a new `lem-control version` print version, commit and (for `lem`) key IDs.
- `releases/latest` follows publication order [W 19]: a patch to an older line is published with
  `make_latest=false`.
- **Compatibility window (Q8):** until 1.0, a control plane accepts every control-protocol version
  any agent since v0.1.0 spoke, and an agent offers every version any control plane since v0.1.0
  accepts (ADR-0004 §9). Every wire addition is a new version (unknown members are rejected per
  version); that is accepted until 1.0. A 4003 shows as "update required" in `lem status` and the
  dashboard.
- **The first release freezes wire v1's `auth.*`, `hello` and `hello_ack`** [V ADR-0004 §9,
  `0004-agent-resources-execution-and-local-api.md:893-897`].

### 4.3 Reproducible builds

- `CGO_ENABLED=0 GOTOOLCHAIN=local go build -mod=vendor -trimpath -buildvcs=false -ldflags "-s -w
  -X main.version=V -X main.commit=SHA"`, from the vendored tree that is published as the source
  asset, with the toolchain pinned by image digest. Go ≥ 1.21 builds reproducibly from the same
  source with `CGO_ENABLED=0 -trimpath` [W 8]; `-buildvcs=false` and `-mod=vendor` make a build from
  the source tarball, which has no `.git`, equal the official one (VCS stamping needs a repository,
  and `vendor/` changes the default `-mod` [W 20]). The agent needs no cgo: account lookups use
  `getent` [V `internal/agent/resources/internal/tmux/cwd.go:92-111`].
- Tarballs, the source tarball included: built inside the pinned image (`git archive` and
  `go mod vendor` too, since `git archive`'s output has changed between git versions), GNU tar
  `--sort=name --mtime=@$SOURCE_DATE_EPOCH --owner=0 --group=0 --numeric-owner`, `gzip -n`.

### 4.4 Hosting

GitHub Releases with **immutable releases**: once published, the tag cannot move and assets cannot
be changed or deleted, though notes stay editable and the release itself can be deleted [W 3]. A
**tag ruleset** restricts updates and deletions of `v*` tags before publication too, and a branch
ruleset protects the trunk and the default branch [W 21]; both bind CI and other writers, not the
admin (§3). Integrity comes from the signature, so `lem update --from DIR` accepts any copy.

## 5. Signing and verification

### 5.1 The key

- **One pinned key `K`**, minisign format [W 6], with an encrypted backup copy kept offline in a
  separate place (Q1). A backup covers "lost"; a second pinned key would only add a second thing
  to steal. The code holds a key *set*, so rotation (§5.5) works.
- `K` is pinned in `internal/release/keys.go` and in `install.sh` (SPKI PEM). Test keys exist only
  behind a build tag that release builds never set (R-11).
- Signing decrypts `K` on the maintainer's machine, which also runs the build containers. Signing
  in a separate session only keeps `K` out of processes the build starts; it does not protect `K`
  from a compromised machine, whose user drives Docker and so is root-equivalent (§3). A
  hardware-held key would (Q1).
- Lem's own strict format parser, then `crypto/ed25519` (canonical encodings, ADR-0002 §5) over
  `x/crypto/blake2b`; `aead.dev/minisign` [W 7] is a second implementation in the vector tests.
- **GitHub's release attestation** is created automatically when an immutable release is published
  and covers every asset; `gh release verify-asset` checks it [W 3]. It is forensic: GitHub says
  attestations are "not a guarantee that an artifact is secure" [W 4], and nothing outside the
  account monitors it. No `cosign` bundle is produced (§13).

### 5.2 The manifest

`lem-release.txt`: ASCII, LF, at most 16 KiB, exactly this grammar, parsed only by Go:

```text
lem-release v1
version X.Y.Z
commit <40 lower-case hex>
date YYYY-MM-DD
format enrollment <n>                                      (one per file under the format rule,
format state <n>                                            §8.3: the schema the release reads
format install <n>                                          and writes)
file <64 lower-case hex sha256> <decimal size> <name>      (one or more)
```

- The first four lines appear once each, in order; `file` names match
  `^[a-z0-9][a-z0-9._-]{0,127}$` and are unique; anything else rejects the manifest.
- The trusted comment must be `lem-release v1 X.Y.Z` (checked in Go; the shell does not).
- The signature is verified over the exact bytes before the manifest is parsed.
- **Copy, hash, use only the copy:** each file is copied into the 0700 staging directory while it
  is hashed, and the source is never reopened, so no one can swap it between check and use.

### 5.3 Who verifies what

| Step | Verifier | Checks |
|---|---|---|
| `install.sh` | OpenSSL ≥ 3.0 | Algorithm `ED`; key ID equals `K`'s; Ed25519 over BLAKE2b-512 of the manifest; global signature; then exactly one `file` line selected by its computed name (`awk` exact match) and that tarball's SHA-256 and size |
| `lem install`, `lem update` | Go, in the running binary | All of the above, the full grammar, the trusted comment, the os/arch selection, the downgrade rule (§8.2) and the archive allowlist (§6.5). For `lem install` launched by `install.sh` this re-check is circular: it is a parser control, not a bootstrap control |
| CI, after publication (R-10) | A fresh runner | `install.sh` and `minisign -V` with the production key; `gh release verify-asset`; the shipped binary's `lem version --keys` equals exactly `{K}` |

### 5.4 Release ceremony

1. The maintainer pushes the tag `vX.Y.Z` at a commit SHA they noted; the tag ruleset protects it.
   The push runs `release-check.yml` (`contents: read`, no `id-token`, actions pinned by SHA as
   `ci.yml` does), which builds that commit and publishes only its hashes as a job artifact.
2. From **their own checkout**, `scripts/release-build.sh SHA` builds every asset in the pinned
   containers and writes `lem-release.txt`. It refuses unless the checkout is clean, `HEAD` equals
   `SHA` and the **remote** tag does (`git ls-remote origin refs/tags/vX.Y.Z`), then compares its
   hashes with CI's (R-08).
3. In a separate signing session: `minisign -S -s K -m lem-release.txt -t "lem-release v1 X.Y.Z"`.
4. `scripts/release-publish.sh` checks the remote tag against `SHA` again, then runs
   `gh release create --draft`, uploads and publishes from the maintainer's machine; publishing makes
   the release immutable and attested to that tag's commit. R-10 then runs.

No CI job holds write permissions or an OIDC token: CI can fail the comparison but cannot produce,
sign or publish anything.

### 5.5 Rotation and compromise

- **Planned, or `K` stolen while still held:** a release signed by `K` ships a binary pinning `{K'}`,
  plus a security advisory (§10). Agents that update trust only `K'`; agents that have not updated
  still accept `K` (the residual in §3). R-12 tests this.
- **`K` lost:** restore the backup and rotate as above.
- **`K` and its backup lost:** users must reinstall with a new `install.sh` verified out of band.

**Self-builders** can reproduce the official binaries from the source asset (§4.3); a self-hosted
control plane works with the official agent (§7). There is no unsigned install path in the shipped
binary; tests use test-key releases (§11.1).

## 6. The installer

### 6.1 Form

The installer is Go in the verified binary: it can verify signatures, write atomically with
`O_NOFOLLOW`, lock, and drive `systemctl --user`, under Go tests. The installer library takes every
path and the `systemctl`/`loginctl` runner as parameters; nothing below `main` reads the
environment, so unit tests use fakes and cannot reach a real `~/.config` or user manager (§11.1).

### 6.2 `install.sh` (bootstrap)

The whole script is the body of `main`, called as `main "$@"` on its last line, so a truncated
`curl | sh` executes nothing.

1. Refuse `id -u` = 0, and anything but Linux on `x86_64` or `aarch64`.
2. Require `curl` or `wget`, `openssl` ≥ 3.0, `sha256sum`, `tar`, `gzip`; else name the package
   and stop. OpenSSL in FIPS mode has no BLAKE2b; the script fails closed and says so.
3. Stage in `~/.local/lib/lem/.staging-<random>/` (0700; not `/tmp`, which may be `noexec` and
   which §6.6 forbids), and write a marker file `.lem-staging` in it first. Fetch `lem-release.txt`
   and `.minisig` from `https://github.com/lem-app/lem/releases/latest/download/` (or the release
   `LEM_VERSION` names), verify (§5.3), print version and date, fetch and check the tarball.
4. Extract only `lem` and run `.staging-…/lem install --release-dir .staging-…`.

On failure the script never `rm -rf`s: it removes the files it created, by name, or leaves them for
`lem install`, which removes marker-bearing `.staging-*` directories file by file.

OpenSSL details for the implementer: `K` is pinned as SPKI PEM; base64 lines over 64 characters
need `openssl base64 -d -A` (the signature line is 100 characters); `pkeyutl -verify -rawin` reads
from a file, never stdin [W 9]; its exit status for `-verify` is undocumented, so the script
requires both status 0 and the exact success line.

`curl … | sh` has no terminal: enrollment and linger are non-interactive and the install stops at
step 6 with the command to resume. The safer documented paths: fetch `install.sh` from a pinned
commit, or check it with `minisign -Vm install.sh -P <K>`, then run it.

### 6.3 Preflight (changes nothing)

- Refuse `euid` = 0. Require a user manager: `systemctl --user is-system-running` prints a state
  (`degraded` counts; the exit status does not) and `%t/systemd/private` exists, the agent's own
  check [V `internal/agent/resources/internal/tmux/provider.go:103-113`].
- **Resolve tmux once** to an absolute path, check ≥ 3.2 by running that path, and render it into
  both units; missing or too old: print the distro's install command and stop (ADR-0004 §11).
- Compare `HOME`, `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME` between the shell and
  `systemctl --user show-environment`; stop on any difference, since `lem enroll` in the shell and
  `lem agent run` in the unit must open the same state directory
  [V `internal/agent/devstate/dir.go:42-53`].
- **Refuse network file systems** for `HOME` and the state directory, by the file-system type in
  `/proc/self/mountinfo` (`nfs*`, `cifs`, `smb3`, `afs`, `ceph`, `fuse.sshfs`, `fuse.rclone`, …;
  `statfs` cannot tell FUSE file systems apart). Hosts sharing a home would share one identity (and
  supersede each other under ADR-0002 §7.2), one `current` symlink and one set of units (Q11).
- **Name check:** if another `lem` is on the shell's or the manager's `PATH` (the Lem editor ships
  one), warn which one wins. Units use absolute paths and are unaffected (Q12).
- Refuse when already enrolled to a `cp_origin` other than `--cp`.

### 6.4 `lem install`, step by step

Prompts have flags; in a non-interactive run a missing flag means "no".

1. Preflight (§6.3). `flock` `~/.local/lib/lem/.lock`.
2. Verify and stage the release (§5.2, §5.3); build `~/.local/lib/lem/V/` from the archive's
   allowlisted entries plus the manifest and signature (never by renaming the staging directory,
   which also holds the tarball).
3. Switch `current` to `V` (a new symlink renamed over the old; the old target becomes
   `previous`), and point `~/.local/bin/lem` at `current/lem`. If `~/.local/bin` is not on `PATH`,
   say so; never edit shell profiles.
4. **Render `V/units/`** and place, each through a temporary file and a rename:
   `$XDG_CONFIG_HOME/systemd/user/lem-tmux.service` and `lem-agent.service` (tmux's and `current/lem`'s
   absolute paths, with spaces and `%` escaped for `ExecStart`), and `$XDG_CONFIG_HOME/lem/tmux.conf`.
   The templates are data from the signed tarball, not the running binary's embedded copy, so any
   binary can render any release's units (§8.1). With `--ca-file F`, copy it to
   `$XDG_CONFIG_HOME/lem/ca.pem` (§12). `systemctl --user daemon-reload`.
5. `systemctl --user enable --now lem-tmux.service`.
6. Enroll (§7). Already enrolled to the same control plane: show `lem status` and continue.
7. Only once enrolled: `systemctl --user enable --now lem-agent.service`, then the health check
   (§8.4).
8. Linger: if off, explain that the agent and every shell stop at logout without it (ADR-0004 §11)
   and ask. On `yes` (or `--enable-linger`), run `loginctl enable-linger` as the user (upstream
   polkit allows `set-self-linger` [W 10]); if a distribution refuses, print the `sudo` command.

### 6.5 Layout, archive handling and bookkeeping

| Path | What |
|---|---|
| `~/.local/lib/lem/` (0700) | `V/` per version (binary, `units/`, licences, the verified manifest and signature), `current`, `previous`, `install.json`, `.lock`, `.staging-*` |
| `~/.local/bin/lem` | symlink to `current/lem` |
| `$XDG_CONFIG_HOME/systemd/user/lem-{agent,tmux}.service` | rendered units |
| `$XDG_CONFIG_HOME/lem/{tmux.conf,ca.pem}` | config |
| `$XDG_STATE_HOME/lem/` | **the agent's** (ADR-0004 §8); the installer never writes there |

- **Archive:** entries are read only from the staged, hashed copy, and only regular files on a name
  allowlist, with no `..`, absolute path, link or device, mode at most 0755, 128 MiB in total.
- **Write-ahead record:** before each write, `install.json` records the path and the hash it is
  about to write (and, for a directory, that this installer is creating it). A file is "ours" if its
  content equals a template rendered for this machine or a recorded hash. `install.json` carries a
  `schema` and is under the format rule (§8.3): a binary that finds a newer one changes nothing and
  says to run a newer `lem`.
- **Versions kept:** `current`, `previous`, and any version marked `failed` (kept for diagnosis,
  never a rollback target). The old `previous` is deleted only after the new version passes health.

### 6.6 What the installer never does

- Run as root, call `sudo` or `su`, install packages, or write outside `$HOME` (the linger file is
  written by logind).
- Execute or extract anything before its signature and hash pass.
- Enable linger, restart `lem-tmux.service` or complete enrollment without consent.
- Follow a symlink it did not create, or overwrite a file that is not "ours" (a user-edited unit is
  reported with a diff and kept unless `--force` and `yes`).
- Delete a directory recursively, or touch `~/.lem/`, `~/.tmux.conf`, shell profiles or the state
  directory (except renaming it, §6.8).
- Contact anything but the release host and, during enrollment, the chosen control plane.

### 6.7 Idempotency, interruption, and running inside a Lem terminal

- Re-running `lem install` verifies every recorded file, repairs missing ones, reports changed ones
  and restarts nothing unchanged; a run that stopped at step 6 (enrollment) resumes there.
- Every step is a rename or idempotent and recorded before it runs, so an interrupted run converges
  on the next one; a `.staging-*` leftover is removed, file by file, only if it holds the
  `.lem-staging` marker or `install.json` records creating it.
- If `current` differs from the running agent's `/proc/<MainPID>/exe` (an update interrupted between
  switch and restart), `lem install` and `lem update` run the pending health check; every other
  command (`lem status`, `lem agent run`) only reports it.
- **Inside Lem** (`/proc/self/cgroup` in `lem-tmux.service` or `lem-agent.service`), `lem uninstall`
  and `lem update --restart-terminals` ask their questions, then re-run in a transient unit
  (`systemd-run --user --collect`) and print how to follow it; otherwise they would kill themselves.

### 6.8 Uninstall

`lem uninstall` stops and disables both units; stopping `lem-tmux.service` ends every terminal, and
run from inside Lem it removes what may be the machine's last access path, so its confirmation says
both. Then:

- It deletes only paths in a set **computed by the code**, intersected with `install.json`, and only
  those that are "ours": §6.5's fixed names, and inside each directory under `~/.local/lib/lem/`
  whose name matches the SemVer pattern (opened relative to that directory's descriptor, never
  following a symlink) only the archive-allowlist names plus the manifest and signature. A corrupted
  `install.json` can only shrink the set. A directory goes (`rmdir`) only if empty and recorded as
  created by the installer. `~/.local/bin/lem` goes only if it is a symlink into `~/.local/lib/lem/`.
- `loginctl disable-linger` runs only if this installer enabled linger, and only after asking.
- The state directory is kept. `--purge-state`, after a second confirmation and a reminder to remove
  the machine in the dashboard first (ADR-0002 §11), **renames** it to `lem.purged-<UTC time>` and
  prints the path. It deletes nothing, so the device private key stays on disk in the renamed
  directory until the owner deletes it.

## 7. Enrollment hand-off and the control-plane pin

- `lem install --cp <origin>` (or a prompt) runs the `lem enroll` flow unchanged (ADR-0002 §6): only
  `yes`, or both `--expect-issuer` and `--expect-account`, confirm [V `cmd/lem/enroll.go:37-48`].
  Without them a non-interactive install stops at step 6 and says to resume with `lem install`.
  `lem enroll` stops telling installed systems to run `lem agent run` in the foreground
  [V `cmd/lem/enroll.go:82`]: it prints `lem install` (to resume) or `systemctl --user enable --now
  lem-agent.service`.
- No compiled-in default control plane (Q6): the origin is typed or passed, and shown back first.
  It is stored as `cp_origin` and bound into every signed layout (ADR-0002 §5). Updates never change
  it. Changing control plane is documented manual steps, the ones `ErrRevokedState` already points
  to [V `internal/agent/enroll/enroll.go:44-49`]: stop `lem-agent.service`, rename the state
  directory aside, `lem enroll --cp <new>`, start the agent. Terminals keep running throughout.
- A private CA comes in by `--ca-file` (§6.4 step 4); TLS is always fully verified (ADR-0002 §7.1).
- The control plane never triggers or delivers updates; the dashboard shows each machine's
  `agent_version` from `hello` (ADR-0004 §9).

## 8. Updates

### 8.1 One binary does the whole update

`lem update [--version vX.Y.Z] [--from DIR]` runs entirely in the installed (old) binary, under its
own lock: fetch and verify with its pinned keys (§5.3), apply §8.2, stage `V/`, then the sequence of
§8.4. It never executes the new binary except as the restarted unit.

The new release's unit templates reach the machine as **data**: the tarball's `units/` is verified
with everything else and rendered by the old binary (§6.4 step 4). The binary's embedded copy
[V `internal/agent/resources/internal/tmux/units.go:29`] serves only the harness; R-13 checks the two
are identical. No exec contract or lock hand-off between versions exists.

What stays a cross-version contract is small and frozen at v0.1.0:

- the tarball layout (`lem`, `units/` with exactly those three files) and the manifest grammar;
- the placeholders, exactly `@LEM_BIN@` and `@TMUX_BIN@`. A rendered file that still holds an
  `@…@` token, or fails `systemd-analyze --user verify`, is refused before anything is placed;
- `install.json`, under the format rule (§8.3).

Anything an update would need beyond that is an ADR change and a manual `lem install` step in the
release notes. I-15 runs the v0.1.0 updater against a later release.

`--check` reports the latest version and date. `--rollback` runs §8.4's rollback sequence on
`previous` after re-checking its stored hashes against its stored manifest (not the signature: its
key may no longer be trusted).

### 8.2 Downgrade protection

- A manifest older than the installed version is refused, and so is the installed version with
  different hashes.
- An explicit downgrade needs `--allow-downgrade` and an interactive `yes`.
- Automatic rollback goes only to the version that was running before, never to one an attacker
  chose. The floor is local state, writable only by the same UID, which is out of scope (§3).

### 8.3 Persisted formats and the rollback floor

- **Files under the rule:** `enrollment.json`, `state.json`, `install.json`. Any change to one bumps
  its schema; the manifest's `format` lines state the schemas each release reads and writes.
  **Exempt:** `status.json` (no `schema` [V `internal/agent/devstate/status.go:39-45`]; lenient from
  now on), `journal.log` (read leniently [V `internal/agent/resources/state/journal.go:175-182`]),
  `identity.key` (fixed PKCS#8 [V `devstate/key.go:80-109`]), the `revoked` marker
  [V `devstate/enrollment.go:154`].
- **Readers tolerate a newer schema without rewriting it.** `state.json` already does: degraded,
  never renamed or rewritten [V `internal/agent/resources/state/store.go:126-133`]. Given a newer
  `enrollment.json`, `lem agent run` exits with a new status 4 ("written by a newer agent: run
  `lem update`"), listed in `RestartPreventExitStatus`. It already fails before writing anything
  (`LoadEnrollment` comes before `state.json` is opened [V `cmd/lem/agent.go:74-85`]); status 4 only
  stops the crash loop. `install.json`: as §6.5.
- **A migrating release writes its new schema at once.** There is no deferral: `enrollment.json` is
  rewritten at `auth.ok`, before `hello` [V `internal/agent/hostagent/control.go:202-214`], so a
  deferral would make every migrating release carry the previous writer. Instead, a release that has
  migrated cannot be rolled back automatically; the readers above keep the data safe, and the floor
  reports it.
- **Rollback floor, read from disk** after the agent is stopped (§8.4): a target whose manifest does
  not read the schema on disk is refused. Read rather than recorded, it cannot go stale.
- **When the floor refuses:** the failed version stays `current` and is started again, since it is
  the only binary that reads those files (its start limit stops it if it crash-loops).
  `install.json` records "rollback refused: format change", and `lem status` and `lem update` say
  "update to V failed; cannot roll back across a format change; the fix is a newer release".

### 8.4 Health check and automatic rollback

**Update sequence:** record whether the old agent is connected (below), switch `current` to `V`,
render `V/units/` and `daemon-reload` (§6.4 steps 3–4), restart `lem-agent.service`, check health.

**Healthy**, within 60 s, means:

- `systemctl --user show lem-agent.service` reports `ActiveState=active` and `/proc/<MainPID>/exe`
  resolves into `V/`, with `NRestarts` unchanged for 20 s; and
- **if the old agent was connected**, the new one reaches `connected`. Without this, a release that
  cannot reach the control plane (a TLS regression, a 4003) would pass and strand a machine
  reachable only through Lem; blocking the control plane meanwhile only causes a reported rollback.

`connected` counts only if `status.json`'s `pid` equals the unit's `MainPID` at that moment and its
`since` is later than the unit's `ExecMainStartTimestamp`, for the old agent and the new one alike.
A killed agent leaves its last word on disk [V `internal/agent/hostagent/agent.go:181-187`, `:248-249`];
the pid and time checks keep that stale `connected` from counting.

The agent retries network errors forever and exits only on revocation (status 3, reported, not
rolled back) [V `internal/agent/hostagent/agent.go:188-230`], so an outage alone fails nothing.

**Rollback sequence** (failure, or `--rollback`), all in the old binary:

1. `systemctl --user stop lem-agent.service`, so nothing can migrate a file after the next step.
2. Check the floor on the files now on disk (§8.3); if it refuses, stop here (§8.3's end state).
3. Mark `V` failed, switch `current` back.
4. Re-render the **previous version's** `units/` over the files the update wrote (they are "ours" by
   recorded hash) and `daemon-reload`, so the old binary never runs under the new unit file.
5. `systemctl --user reset-failed lem-agent.service` (start limits apply to manual starts [W 18]),
   start, and **health-check the rollback** the same way; a failed rollback is reported as such.

### 8.5 Live terminals, and no automatic update

- Shells live in `lem-tmux.service`, which the agent unit `Wants=`/`After=` without `PartOf=`
  [V `units/lem-agent.service:13-16`]: an update restarts only the agent, shells survive (ADR-0004
  T4), connections end and browsers reconnect. Operations in flight end too (P6 will want to wait).
- A changed `lem-tmux.service` or `tmux.conf` is placed, but the running server is left alone:
  "terminal server restart pending: ends N terminals", restarted only by `--restart-terminals` and
  `yes` (§6.7 inside Lem).
- No timer, background download or CP-triggered update (Q4); `lem update --check` shows the latest,
  advisories go out as in §10.

## 9. Control plane for self-hosters (only if Q7 ships it)

Upgrade: stop, copy the database and the permit key, replace the files, start. No downgrade after a
migration (the store refuses a newer database [V `internal/cp/store/migrations.go:206-247`]):
rollback is restoring the copy, and **every** machine then raises `machine.clone_or_rollback`
because its continuity token moved on (ADR-0002 §7.2). Clone detection only ever alerts, so this
trains owners to dismiss its one signal: the procedure says so and tells the owner to note which
alerts followed the restore. Labelling them in the dashboard is LATER. The window (§4.2) lets
either side be upgraded first.

## 10. Platforms, distribution floor, advisories

| Platform | v0.1.0 | Notes |
|---|---|---|
| Linux amd64, arm64, with a user manager, tmux ≥ 3.2 and OpenSSL ≥ 3.0 | **Yes** | E.g. Debian 12+, Ubuntu 22.04+, RHEL-family 9+, current Fedora [A]. Excludes RHEL 8, Debian 11, Ubuntu 20.04 (Q9) |
| WSL2 with systemd enabled | Best effort | systemd is the default only for current Ubuntu from `wsl --install` [W 11]. systemd services do not keep a WSL instance alive and an idle instance stops after `instanceIdleTimeout` (15 s; −1 disables) [W 11, W 12]: the installer explains the Windows-side setting and never edits it. Linger does not change that |
| No user manager (most containers, WSL without systemd) | No | Refused at preflight (ADR-0004 T35) |
| macOS | No | launchd agents, a runtime directory, an ADR-0004 amendment (its tmux provider requires `systemd --user`), notarization (Q5) |
| Native Windows | No | No tmux |

**Advisories (Q10):** GitHub Security Advisories on `lem-app/lem` plus release notes; a fix release
names the advisory. Without auto-update, a fleet that never hears of a fix is the largest residual.

## 11. Tests

### 11.1 Containment

Installer runs (`lem install|update|uninstall`, `install.sh`, anything calling a real `systemctl`
or `loginctl`) happen only through the in-container entry point `lem-installer-test-entry`, which
carries the guard. The host-side launcher, `scripts/installer-test.sh`, never runs as root and only
builds the image and starts the container. The entry point refuses unless **all** hold:

1. It runs as root inside the purpose-built image, which carries a root-owned marker
   `/etc/lem-installer-test` written at image build. On a disposable GitHub-hosted VM [W 14] the
   job's first step writes the marker with the current `boot_id` and `GITHUB_RUN_ID`, and the entry
   point requires both to match, so a marker copied to a developer host stops counting at the next
   boot or run. The guard stops accidents, not a deliberate operator.
2. It creates a throwaway user itself and runs the installer only as that user, never as the
   invoking UID.
3. That user's `HOME`, and every parent of it, is not a bind mount from outside (`/proc/self/mountinfo`).
4. Local containers are never `--privileged`.

`systemd-detect-virt` is no guard: WSL reports a container, and toolbox, distrobox and
devcontainers mount the real home [W 22]. Go unit tests use §6.1's fakes and never execute
`systemctl` or `loginctl`. **G-1:** without the marker, or with a bind-mounted `HOME`, the script
refuses before creating a user. Images carry the `org.lem.harness` label for `scripts/e2e-clean.sh`.
Signed test releases use test keys (§5.1); only R-10 uses the production key.

### 11.2 Verification (Go tests and `install.sh` against shared vectors)

`protocol/release-v1-vectors.json`: manifests, signatures and tarballs made with real minisign 0.12
[W 5] and test keys. The Go verifier, `aead.dev/minisign` and `install.sh` must agree on each
signature vector; non-canonical-signature vectors are Go-only, since OpenSSL and Go's strict rules
may legitimately differ.

| ID | Attack, expected result | Control |
|---|---|---|
| R-01 | One byte changed in the tarball or the manifest → refused before extraction; the install tree is byte-identical afterwards | Hash and signature |
| R-02 | Another key's signature; a forged key ID; legacy `Ed`; a valid signature whose trusted comment names another version (Go) → refused | Pinned key; algorithm; comment |
| R-03 | Manifest grammar vectors (CR, trailing space, duplicate or unknown line, duplicate or bad name, 16 KiB + 1) → refused by Go, and nothing is parsed before the signature passes | Strict manifest |
| R-04 | A signed tarball with `../x`, an absolute path, a symlink, a hard link, a device, a name off the allowlist, or 128 MiB + 1 → refused | Archive allowlist |
| R-05 | No file for this arch, or an amd64 tarball for arm64 → refused | Arch selection |
| R-06 | `--from DIR` where a second user swaps the tarball after it was hashed → the staged copy is used; the swap has no effect | Copy-hash-use |
| R-07 | `install.sh` truncated at every line boundary executes nothing; without OpenSSL ≥ 3.0, under FIPS, or as root it stops before executing anything; with `/tmp` mounted `noexec` it succeeds | `main "$@"`; preconditions; staging under `HOME` |
| R-08 | `release-check.yml` rebuilds the commit and every hash matches; with one build input changed on purpose it fails | Reproducibility (the ceremony's check) |
| R-09 | `release-build.sh` with a dirty checkout, with `HEAD` ≠ the given SHA, or with the remote tag elsewhere → refuses; the remote tag moved between build and `release-publish.sh` → publish refuses | Ceremony builds the commit, not the tag |
| R-10 | After publication, on a fresh runner: `install.sh` installs it; `minisign -V` and `gh release verify-asset` pass; `lem version --keys` is exactly `{K}`; re-uploading an asset is refused | The release as shipped; immutability |
| R-11 | A release build with the test-key build tag set → `release-build.sh` refuses; `lem version --keys` of a test build never equals `{K}` | Test keys never ship |
| R-12 | A binary pinning `{K1}` accepts a K1-signed release pinning `{K3}`; the updated binary refuses a later K1-signed release | Rotation |
| R-13 | The tarball's `units/` equal the binary's embedded templates byte for byte; a template with an unknown `@…@` token is refused before anything is placed | One template source; frozen placeholders |

### 11.3 Installer and update (real `systemd --user`, §11.5)

| ID | Attack or case, expected result | Control |
|---|---|---|
| I-01 | Before the run, list every path outside `HOME` the throwaway user can write (`find / -xdev -writable`, run as that user: `/tmp`, `/var/tmp`, `/dev/shm`, `/run/user/<uid>`); after it, nothing there has changed except the linger file and the user manager's runtime files. No sandbox mechanism: in a user manager `ProtectSystem=` is unavailable [W 13]. As root the installer refuses | Nothing outside `HOME`; no root |
| I-02 | A test-build hook kills the installer after each step of §6.4 and of §8.4's sequences → the next run converges; `current` always names a complete version; no unrecorded file is left | Write-ahead record; renames |
| I-03 | Re-install of the same version: no file rewritten, both units' `MainPID` unchanged; a user-edited unit is reported and kept | Idempotency |
| I-04 | Uninstall with canaries in `~/.local/lib/lem/`, `~/.config/systemd/user/`, `~/.lem/`, `~/.tmux.conf`, `~/.ssh/authorized_keys`, a modified unit, a foreign `~/.local/bin/lem`, and `~/.local/lib/lem` replaced by a symlink → all survive, the symlinked case refuses. With `install.json` edited to list `~/.ssh/authorized_keys` (hash matching) → it survives. `--purge-state` → the state directory is renamed, nothing deleted | Computed deletion set; no recursive delete; purge by rename |
| I-05 | Linger: non-interactive without `--enable-linger`, and `no` → absent; `yes` → present; uninstall disables only what it enabled; a denying polkit policy → command printed, nothing else run | Consent |
| I-06 | Non-interactive without both `--expect-*` → no machine, agent never started, the resume command printed; `lem install` again resumes. Enrolled to another `cp_origin` than `--cp` → refused | Enrollment never automatic; pin |
| I-07 | Shell and manager differ in `HOME` or an `XDG_*` → stops before writing. `HOME` on NFS → refused. Another `lem` earlier on `PATH` → warned | Preflight |
| I-08 | Older signed version, or same version with other hashes → refused; `--allow-downgrade` non-interactively → refused | Downgrade |
| I-09 | A release whose `lem-agent.service` template differs from the installed binary's → after `lem update` the new text is placed | Templates as signed data |
| I-10 | Update, let the new version rewrite every persisted file with a bumped schema, force the rollback → refused by the floor, the failed version stays current, `lem status` reports it; with unchanged schemas → the old version starts with every resource row and the revocation list intact. A new agent that migrates while crash-looping is caught: the agent is stopped before the floor is read. An old binary given a newer `enrollment.json` exits 4 and is not restarted | Format rule; floor after stop; tolerant readers |
| I-11 | A test release that exits 1 at once → rolled back (after `reset-failed`), old version healthy, shell alive. A release whose unit file the old binary cannot run under (an extra `ExecStart` argument) → rolled back with the old units re-rendered, old version healthy. A release that never connects while the old one was connected → rolled back; the old agent killed with `SIGKILL` beforehand, leaving a stale `connected`, does not make it pass. CP stopped before the update → no rollback. A rollback target that also fails → reported as a failed rollback | Health check (pid and time); old units restored; rollback health |
| I-12 | Update with a live terminal: shell PID survives; `lem-tmux.service`'s `MainPID` unchanged even when `tmux.conf` changed | Agent-only restart |
| I-13 | `lem uninstall` and `lem update --restart-terminals` typed inside a Lem terminal complete (via the transient unit), with nothing half-removed | Transient-unit re-run |
| I-14 | Self-hosted CP with a private CA via `--ca-file`: enroll and connect succeed; without it the agent refuses the certificate (N-14); with `LEM_CA_FILE` set as well, that file wins | CA file read by the agent; precedence |
| I-15 | A v0.1.0 install updated by its own v0.1.0 binary to a test-key "next" release built from a later commit (changed units, an `install.json` schema bump) → placed, healthy, and rolled back cleanly on a forced failure | Frozen cross-version contract (§8.1) |

### 11.4 Unit templates under a real `systemd --user`

| ID | Check | Fails if |
|---|---|---|
| S-01 | `systemd-analyze --user verify` passes on the rendered units, including a tmux path with a space | A bad template or escaping |
| S-02 | Shell PIDs are in `lem-tmux.service`'s cgroup; `systemctl --user restart lem-agent.service` (`KillMode=control-group` by default [W 15]) leaves them alive and removes the attach clients | Shells under the agent; `PartOf=` added |
| S-03 | Stopping the agent removes `%t/lem` and leaves `%t/lem-tmux/tmux.sock`; stopping lem-tmux removes `%t/lem-tmux` [W 13], terminals become `unavailable` and no tmux server appears | Shared runtime directory; missing `-N` |
| S-04 | `NoNewPrivs: 1` for the agent, `0` for a Lem terminal's shell, where a root-owned setuid test helper runs with euid 0 | NNP removed from the agent, or added to lem-tmux (it would break `sudo` in every terminal) |
| S-05 | An agent exiting 1 at once ends `failed` with `Result=start-limit-hit` within 60 s and stays stopped; one exiting 3 or 4 is not restarted | The template's `StartLimitIntervalSec=60`, `StartLimitBurst=5` (§12); `RestartPreventExitStatus` |
| S-06 | At boot with linger, lem-tmux starts before the agent, which reports terminals available within 10 s | `After=`; reconciliation |
| S-07 | Sessions are real PAM sessions (`machinectl shell` or `su -l` with `pam_systemd` [A]) ended by `loginctl terminate-user`: with linger, units keep running and start at boot without a login; without it they stop; `host.linger` follows (0004 implementation notes D10) | Linger as documented |
| S-08 | A `~/.tmux.conf` canary is not read; the agent's tmux client is the server unit's binary | `-f`; one resolved tmux path |

### 11.5 Where a real `systemd --user` comes from

- **CI, GitHub-hosted `ubuntu-24.04`:** a fresh VM per job, systemd as PID 1, passwordless sudo
  [W 14], used only for fixtures (marker, throwaway user without sudo, setuid helper, the
  `e2e/compose.yaml` control plane and fake issuer). **Proves** real cgroups, `KillMode`,
  `RuntimeDirectory`, NNP, start limits, Ubuntu's polkit decision, linger across real sessions.
  **Cannot** reboot, log in over SSH, or cover other distributions.
- **The purpose-built image** (Debian 12, Ubuntu 24.04, Fedora; systemd as PID 1 under rootless
  Podman `--systemd=always` [W 17] or Docker with equivalent mounts [A]; never `--privileged`).
  **Proves** boot ordering and linger at boot (a restart is a boot) and the distribution floor.
  **Cannot** show host-kernel, seat or SELinux behaviour.
- **One local VM run before the first release** for a real reboot and SSH login (checklist item).

## 12. Consequences

- **New code:** `internal/release`, `lem install|update|uninstall`, `lem version --keys`,
  `lem-control version`, `install.sh`, `scripts/release-build.sh`, `release-check.yml`,
  `scripts/installer-test.sh` and its image, the vectors. ADR-0001 defect 8 closes with R-01 to R-07.
- **Required code and template changes:** `lem-agent.service` gains
  `Environment=LEM_TMUX_BIN=@TMUX_BIN@` (S-08), `StartLimitIntervalSec=60`, `StartLimitBurst=5`
  (with the manager's defaults, 10 s / 5 [A], and `RestartSec=2`, the sixth start falls outside the
  window and the limit rarely trips) and `RestartPreventExitStatus=3 4`; the agent reads
  `$XDG_CONFIG_HOME/lem/ca.pem` when present, so the unit and a later `lem enroll` trust the same CA
  without a variable (`LEM_CA_FILE` stays and wins when set, for tests and overrides
  [V `internal/agent/tlstrust/tlstrust.go:31-51`]); a newer `enrollment.json` exits 4, `status.json`
  is lenient (§8.3); the templates also ship in the tarball (§4.1); `lem enroll`'s hint (§7).
  `lem-tmux.service` must **not** gain `NoNewPrivileges` (S-04).
- **Future conflict:** NNP on the agent blocks rootless Podman's setuid `newuidmap`/`newgidmap`;
  revisit if the agent launches Podman itself in P6.
- **The first release freezes wire v1**, and the window commits both sides to every version until 1.0.
- **Text to align:** ADR-0002 §6 says "`lem-agent enroll`"
  [V `0002-identity-enrollment-and-connection-permits.md:314`]; the command is `lem enroll`.
- **Operations:** about 20 minutes per release for the key holder, and a dependency on that
  machine's Docker and its disk space, which is tight on the current one.

## 13. Deferred from v0.1.0

- **SBOMs:** nothing consumes them yet; licence files ship in every tarball.
- **A `cosign` bundle:** the release attestation already covers every asset; keyless signing pays
  only when enforced 2-of-2 with minisign (LATER).
- **The GHCR image:** verifying it needs its whole filesystem and configuration (entrypoint,
  environment, user) checked against a specification, and a pull by tag verifies nothing.
- **Grammar checks in the shell:** after the signature passes the content is the maintainer's.
- **`--from URL`:** `--from DIR` covers mirrors and tests.
- **Dashboard reproducibility as a gate:** the maintainer signs a local build; CI's dashboard
  comparison is informational until it is proven reproducible.

## 14. Alternatives rejected

- **An unverified `curl | sh`** (ADR-0001 defect 8); **a shell-only installer** (no atomic writes,
  locking or bounded uninstall under test: the earlier incident's class).
- **`.deb`/`.rpm`, an own repository, Homebrew** (root installs for a user-level agent, ADR-0004 §11,
  and a second signing infrastructure); **Snap, Flatpak** (confinement breaks shells, tmux sockets,
  loopback dials); **the agent in a container** (it must own the user's shells); **`go install`**.
- **Keyless Sigstore as the only root:** a compromised workflow or account signs too, and enforcing
  it brings trusted-root rotation and online TUF into every agent. **A key in CI secrets:** the root
  collapses to CI. **CI builds, maintainer signs (revision 1):** the tag could move while CI held
  write tokens.
- **TUF:** freeze and remote revocation at the cost of several roles and keys; revisit with more
  maintainers or mirrors. **GPG, X.509 code signing:** heavier for nothing minisign lacks.
- **Revision 2's mechanisms, removed:** the place phase (an exec and lock-hand-off contract, §8.1);
  deferred migration (§8.3); a sandbox for I-01 (`ProtectSystem=` fails in a user manager);
  `lem install --local-build` (an unsigned path in the shipped binary).
- **`systemd-detect-virt` as the test guard** (§11.1); **auto-update, CP-pushed updates, an embedded
  dashboard** (§8.5, §7, §4.1).
- **LATER:** a Rekor-logged keyless signature enforced alongside minisign; an update timer; macOS;
  the image.

## 15. Open questions for the owner

Each has a recommended default; the ADR is written for the default.

1. **Signing key: how many, where kept, where used.** *Default:* one pinned key, an encrypted backup
   offline in a separate place, signing on the maintainer's machine in a session separate from the
   build. That keeps the key out of build processes only; a compromised machine gets the key, the
   builds and the publish token alike (§3). *If two pinned keys:* the code already holds a set; both are valid from day one, so either one stolen is
   enough, and §5.5 gains a "sign with the standby" path. *If a hardware-held key:* signing moves to
   that device, the key is out of a compromised machine's reach (the builds still are not), and the
   format changes from minisign to what the device supports (for example `ssh-keygen -Y sign` with
   `ed25519-sk`), and `install.sh`'s verifier changes with it.
2. **Succession: who can sign if the maintainer is unavailable?** *Default:* nobody; releases stop,
   and installed agents keep working. *If a second person:* they hold the backup and know the
   ceremony; the key's exposure doubles.
3. **Where `install.sh` is served, and a key channel outside GitHub.** *Default:* the repository
   (`raw.githubusercontent.com`), and the ADR says plainly that no channel outside the GitHub
   account exists. *If a separately hosted website and DNS (or a keyoxide-style proof) publishes the
   key:* first installs gain an independent check for users who compare it; a redirect host alone
   adds a party that can substitute the script and no protection.
4. **Auto-update.** *Default:* none in v1. *If an opt-in timer:* §8 runs unattended, so the health
   check and rollback must first have been exercised by hand across two releases.
5. **macOS.** *Default:* not in v0.1.0. *If in:* the Apple Developer Program (USD 99/year [A]) for
   notarization and an ADR-0004 amendment for launchd.
6. **Default control plane in the installer.** *Default:* none until Lem Cloud is deployed (P7).
   *If one:* `lem install` suggests it and still asks.
7. **Control-plane artifacts in v0.1.0.** *Default:* ship `lem-control_V_linux_amd64.tar.gz` with
   §9's upgrade procedure, because no hosted control plane exists and an agent release is otherwise
   unusable outside the owner's own deployment. *If none:* the manifest holds agent and source only,
   §9 is dropped, and self-hosters build from source. *If an image as well:* §13's verification
   requirement comes back.
8. **Compatibility window.** *Default:* until 1.0, both sides keep every control-protocol version
   shipped since v0.1.0. *If shorter (say, the last N releases):* old agents get 4003 "update
   required" after N releases, which with manual updates will happen in the field.
9. **Distribution floor.** *Default:* a user manager, tmux ≥ 3.2, OpenSSL ≥ 3.0 for the bootstrap
   (Debian 12, Ubuntu 22.04, RHEL 9 and later [A]). *If older systems:* tmux 3.2 still excludes
   RHEL 8; OpenSSL 1.1 hosts would use the manual minisign path.
10. **Advisory channel and dashboard nagging.** *Default:* GitHub Security Advisories and release
    notes; `lem update --check`; no nagging. *If the dashboard warns about outdated or affected
    agents:* the control plane needs public release data (an outbound fetch that air-gapped
    self-hosts must be able to turn off), never as an update source.
11. **Shared or network home directories.** *Default:* refused at preflight. *If supported:* state
    and the version symlink must be keyed per host (for example by `/etc/machine-id`), a change to
    ADR-0004 §8.
12. **The `lem` name.** The Lem editor also installs `lem`. *Default:* keep the name, warn at
    preflight. *If renamed:* every unit, doc and command changes before v0.1.0, and never after.
13. **Corresponding Source for the dashboard's npm dependencies.** *Default:* the source asset holds
    the lockfile with integrity hashes, pointing at the npm registry. *If owner or counsel want
    them bundled:* the source asset grows by the pnpm store.

---

## Appendix A. Lookups (2026-11-28)

W 3 GitHub immutable releases and `gh release verify-asset` (notes editable, release deletable,
attestation on publish). W 4 GitHub artifact attestations. W 5–7 minisign releases (0.12), format
page, `aead.dev/minisign`. W 8 go.dev/blog/rebuild. W 9 OpenSSL 3.0 pkeyutl(1). W 10 systemd
`login1.policy`. W 11–12 Microsoft WSL systemd and wsl-config. W 13, 15, 18 systemd.exec(5),
systemd.kill(5), systemd.unit(5). W 14 GitHub-hosted runners. W 17 Podman `--systemd`. W 19 GitHub
REST releases (`make_latest`). W 21 GitHub rulesets. W 20 `go help build` and W 22
systemd-detect-virt(1), as checked by review 1. Revision 1's W 1, W 2, W 16 no longer carry a
decision. Still assumed: systemd's numeric default start limits, Docker's mounts for a systemd
container, PAM sessions via `machinectl shell`/`su -l` in CI, tmux behaviour across client and
server binaries, the distribution versions in §10, the Apple fee.

## Appendix B. Response to reviews 1 and 2

**Review 1.** All findings applied: M1 §8.3–8.4 (the floor is read from the files' schemas rather
than recorded, so an interrupted run cannot leave it stale); M2 §8.1 (revised again by review 2); M3 §3, §6.2, Q3; M4 §5.4; M5 §13; M6 §6.1,
§11.1; M7 §6.5, §6.8; S1 §5.1, Q1, R-12; S2 §5.1, §13; S3 §8.4, §12; S4 §6.7; S5 §4.2; S6 §6.3;
S7 §6.2, §5.3; S8 §4.3, §5.4; S9 §5.2; S10 §6.5, §8.1; S11 §6.3–6.4; S12 §7, §12; S13 §3; S14 §11;
S15 §12; N1–N8 §5.3, §11.2, §5.1, §14, §4.2, Q13, §8.2, §8.5; scope §13, §4.2, §9, §10. Rejected:
none. The [R] findings re-checked against code (the strict decoders and the `state.json` corruption
path, per-binary embedding, the never-exiting `Run`, the CP store's newer-schema refusal) hold.

**Review 2.** N1 §8.4 step 4, I-11. N2 by removal (no deferred migration; data safety checked in
`cmd/lem/agent.go:74-85`, `store.go:126-133`), stop before the floor, refused end state (§8.3, §8.4),
I-10. N3 §8.4, I-11. N4 by removal (templates as signed data, no place phase) plus an `install.json`
schema (§8.1, §6.5, §8.3), R-13, I-15. S-A I-01; S-B §3–§5.4; S-C §3, §5.1, Q1; S-D §6.7–6.8; S-E
§6.2, §6.4, §6.7; S-F §6.8; S-G §6.8, §7; S-H §8.3; S-I §4.3; S-J §11.1; S-K §6.3; S-L §12, I-14;
S-M §9 (dashboard labelling LATER); `--local-build` cut; operations note §12.
