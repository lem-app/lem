# ADR-0005: Lem Engine installation, releases and updates

- **Status:** Proposed, revision 5: revision 4 (after reviews `adr-0005-1.md` to `adr-0005-3.md`,
  kept with the review notes; the commit log records what each changed) with the owner's answers of
  2026-11-28 recorded in §15 and lem.gg added as a place `install.sh` and the key are served (Q3).
  The key ceremony was done on 2026-11-29: `K` has the key ID `7203A5CFE7822481`, its public half is
  `lem-release.pub` and is pinned in the binary and `install.sh` (`docs/release/README.md` §1).
- **Date:** 2026-11-28 (revision 5: 2026-11-29)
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

- Nothing is released or signed. The unit templates are embedded for "the installer" to render
  [V `internal/engine/resources/internal/tmux/units.go:19-29`]; `e2e/userd` models only `ExecStart`,
  `RuntimeDirectory`, `Restart`, `RestartSec` and `RestartPreventExitStatus`
  [V `e2e/userd/main.go:16-34`]. Upstream's installer was never imported
  [V `docs/fork/UPSTREAM.md:273-274`]; `lem-control` has no version.
- Persisted engine files are decoded strictly (§8.3). The engine reads `LEM_CA_FILE`
  [V `internal/engine/tlstrust/tlstrust.go:31-34`] and `LEM_TMUX_BIN` [V `cmd/lem/engine.go:109`],
  which no unit sets. The control-plane store refuses a newer database
  [V `internal/cp/store/migrations.go:206-247`] (§9).
- An earlier installer test in this project destroyed data in a developer's real `HOME`, and its
  uninstall deleted a directory it had not verified as its own: hence §11.1, §6.5 and §6.8.

## 2. Decision (summary)

1. **Artifacts:** engine tarballs (Linux amd64, arm64), a source tarball, one signed manifest;
   control-plane artifacts are Q7. SemVer; until 1.0 both sides keep every wire version since v0.1.0.
2. **Hosting:** GitHub Releases on the public `lem-app/lem`, immutable releases and tag rulesets on.
3. **Signing:** one pinned minisign key with an encrypted offline backup. The maintainer builds the
   commit SHA in pinned containers, signs and publishes; CI rebuilds read-only and compares.
4. **Installer:** `lem install|update|uninstall` in the verified binary; `install.sh` only fetches,
   verifies and runs it, and protects a first install only if the script came by a trusted path (§3).
   User-level only. Write-ahead bookkeeping; uninstall deletes only code-computed paths; purge renames.
5. **Enrollment:** hand-off to `lem enroll`; the engine starts only once enrollment is confirmed. The
   control plane is chosen explicitly, pinned, and never an update source.
6. **Updates:** manual. The running binary verifies, stages, renders the unit templates the signed
   tarball carries, health-checks and rolls back, with downgrade refusal, a persisted-format rule and
   a rollback floor read from disk after the engine is stopped. No auto-update.
7. **Platforms:** Linux with a user manager, tmux ≥ 3.2, OpenSSL ≥ 3.0 for the bootstrap; network
   homes refused; WSL2 best effort.
8. **Tests:** a failing-without-it test per control; installer runs only in a purpose-built image or
   a disposable CI VM, behind a guard that also protects a developer machine.

## 3. Threats

| Adversary | Can | Cannot (control) | Residual |
|---|---|---|---|
| Party able to alter bytes on the path of the **first** `install.sh` fetch: a compromised GitHub CDN edge, a TLS-inspecting proxy, a mis-issued certificate; for `https://lem.gg/install.sh` also whoever controls the AWS account (bucket, CloudFront), lem.gg's DNS and registrar, or the homepage's deploy (Q3) | Serve a script that skips verification | — | **Full code execution as the user on a first install.** The first install is authenticated by TLS plus the integrity of whoever serves the script: the GitHub account, or for lem.gg the parties just named. `install.sh`'s minisign check helps only when the script came by a trusted path: a copy reviewed once and reused, a script fetched from a pinned commit, or one checked against `install.sh.minisig` with a key compared across lem.gg and GitHub |
| The same party, against release assets only (a mirror, `--from DIR`, an asset CDN), or against any **update** | Withhold releases; serve an older signed release | Make a verified `install.sh` or the running binary accept unsigned or altered bytes (§5.3) | Freeze. An older signed release on a first install (§6.2 prints version and date). Updates refuse it (§8.2) |
| Compromised maintainer GitHub account | Change `install.sh`, README and release notes (notes stay editable on immutable releases [W 3]); delete the newest release, so `latest` moves back for first installs and updates freeze; create releases | Sign a release; alter a published release's assets. (Rulesets do not stop it: an admin can edit them) | First installs that fetch the altered `install.sh` from GitHub. lem.gg keeps serving the last `install.sh` signed by `K` (its deploy verifies with its own key copy) and publishes the key outside the account, **but only if lem.gg's deploy and its key copy cannot be changed from this GitHub account** (Q3); otherwise every place the key is published sits behind the same account |
| Compromised maintainer machine (it builds, holds the `gh` token and, while signing, the decrypted key) | Everything: sign and publish anything | — | **No control.** Q1's hardware-key option would keep the key, though not the builds, out of its reach |
| Compromised CI, action or npm package | Run with a read-only token (§5.4) | Sign; publish; move a tag (rulesets bind CI); push to protected branches | None: CI is not in the trust path. A malicious **commit** builds faithfully; review is the control |
| Stolen signing key | Sign a release | Deliver it without one of the positions above | Engines that have not updated past the rotation (§5.5) accept it. GitHub's attestation log shows forgeries only to someone who looks (forensic, not detection) |
| Compromised control plane | Owner authority (ADR-0002 §3), including replacing the binary through a terminal | Replace it through any update channel: updates never come from the CP (§7) | As ADR-0002 states |
| Same local UID | Anything (ADR-0004 §10), including the rollback floor | — | Out of scope |

## 4. Artifacts, versions, compatibility

### 4.1 What v0.1.0 contains

| Asset | Contents |
|---|---|
| `lem_V_linux_{amd64,arm64}.tar.gz` | `lem`; `units/` (`lem-engine.service`, `lem-tmux.service`, `tmux.conf`: the same files the binary embeds, R-13); `LICENSE`; `THIRD_PARTY_NOTICES.md`; `licenses/`; `SOURCE` (commit and source asset name) |
| `lem-V-src.tar.gz` | `git archive` of the commit plus `go mod vendor`: the tree the official binaries are built from (§4.3) |
| `lem-release.txt`, `.minisig` | The manifest (§5.2) and its signature |
| `install.sh`, `install.sh.minisig` | The bootstrap of this release, so a cautious user can check the script with `minisign`. The latest is also served at `https://lem.gg/install.sh` (and `.minisig`), with the key at `https://lem.gg/lem-release.pub` (Q3, `docs/release/README.md` §4) |

Q7's default adds `lem-control_V_linux_amd64.tar.gz` (binary, `share/dashboard/`, `share/runtime/`,
licences); the dashboard stays files, as `dashboard_dir` expects [V `internal/cp/config/config.go:112-117`].

### 4.2 Versions and compatibility

- SemVer 2.0 tags `vX.Y.Z`; `-rc.N` prereleases are signed alike and chosen only when named.
  `lem version` and a new `lem-control version` print version, commit and (for `lem`) key IDs.
- `releases/latest` follows publication order [W 19]: older-line patches use `make_latest=false`.
- **Compatibility window (Q8):** until 1.0, each side keeps every control-protocol version the other
  side has shipped since v0.1.0 (ADR-0004 §9); every wire addition is a new version. A 4003 shows as
  "update required" in `lem status` and the dashboard. The first release freezes wire v1's
  `auth.*`, `hello` and `hello_ack` [V `0004-engine-resources-execution-and-local-api.md:893-897`].
- **v0.1.4 is a break, not a version:** it renamed members of the frozen messages and moved the
  control channel to `/v1/engine/control`, retiring `/v1/agent/control`. A v0.1.3 engine gets the
  control plane's 410 Gone on the upgrade request, shows "disconnected" in `lem status` and
  retries on its backoff, never reset, until its machine is upgraded; a v0.1.4 engine against an
  older control plane gets its 404 and does the same, and connects once the control plane is
  upgraded. Machines reachable only through Lem are upgraded first, then the control plane
  (`docs/operations/upgrade.md`, Upgrading to v0.1.4).

### 4.3 Reproducible builds

- `CGO_ENABLED=0 GOTOOLCHAIN=local go build -mod=vendor -trimpath -buildvcs=false -ldflags "-s -w
  -X main.version=V -X main.commit=SHA"`, from the vendored tree published as the source asset, the
  toolchain pinned by image digest [W 8]. `-buildvcs=false` and `-mod=vendor` make a build from the
  source tarball (no `.git`) equal the official one [W 20]. No cgo is needed: account lookups use
  `getent` [V `internal/engine/resources/internal/tmux/cwd.go:92-111`].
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

- **One pinned key `K`**, minisign format [W 6], with an encrypted backup offline in a separate place
  (Q1): a backup covers "lost", while a second pinned key would only be a second thing to steal. The
  code holds a key *set*, so rotation (§5.5) works. `K` is pinned in `internal/release/keys.go` and
  `install.sh`; test keys exist only behind a build tag release builds never set (R-11).
- Signing in a session separate from the build only keeps `K` out of build processes; it does not
  protect `K` from a compromised maintainer machine (§3). A hardware-held key would (Q1).
- Lem's own strict format parser, then `crypto/ed25519` (canonical encodings, ADR-0002 §5) over
  `x/crypto/blake2b`; `aead.dev/minisign` [W 7] is a second implementation in the vector tests.
- **GitHub's release attestation**, created on publishing an immutable release, covers every asset
  (`gh release verify-asset` [W 3]). It is forensic: "not a guarantee that an artifact is secure"
  [W 4], and nothing outside the account monitors it.

### 5.2 The manifest

`lem-release.txt`: ASCII, LF, at most 16 KiB, exactly this grammar, parsed only by Go:

```text
lem-release v2
version X.Y.Z
commit <40 lower-case hex>
date YYYY-MM-DD
format <kind> <n>                                          (one per file under the format rule,
                                                            §8.3: enrollment, state, install)
file <64 lower-case hex sha256> <decimal size> <name>      (one or more)
```

- The first four lines appear once each, in order; `file` names match
  `^[a-z0-9][a-z0-9._-]{0,127}$` and are unique; anything else rejects the manifest.
- `<kind>` is any `[a-z]+`, unique. A binary applies the floor (§8.3) only to kinds it knows; an
  unknown kind names a file it never touches.
- **No other line type is ever added to a grammar version.** A new one, or anything an older
  updater must not install, means the next version, which older updaters refuse
  (`ErrManifestVersion`: "this release uses a newer manifest format than this lem can read; install
  it by hand as its release notes say"); their users reinstall by hand, as the release notes say.
- **v2 (v0.1.4)** has v1's lines exactly; it exists so that v0.1.3 and older refuse v0.1.4, whose
  archive renames the engine unit (§6.5) and whose engine dials an endpoint older control planes
  do not serve. Their `lem update` and `lem update --check` stop at the manifest, before anything
  is staged or changed; the way up is the installer (§6.9). `Verify` requires v2 (a validly signed
  v1 release is `ErrManifestOld`, so no v0.1.4 `lem` installs a pre-v0.1.4 version);
  `ParseManifest` still reads v1, only for the stored manifests of versions installed before
  v0.1.4 (§8.3's floor reads their `format` lines). Reading v1 goes after v0.2.
- The trusted comment must be `lem-release v2 X.Y.Z` (checked in Go; the shell does not).
- The signature is verified over the exact bytes before the manifest is parsed.
- **Copy, hash, use only the copy:** each file is copied into the 0700 staging directory while it
  is hashed, and the source is never reopened, so no one can swap it between check and use.

### 5.3 Who verifies what

| Step | Verifier | Checks |
|---|---|---|
| `install.sh` | OpenSSL ≥ 3.0 (or `minisign`) | Algorithm `ED`; key ID equals `K`'s; Ed25519 over BLAKE2b-512 of the manifest; global signature (each `pkeyutl` verdict: status 0 and its exact success line, §6.2); then exactly one `file` line selected by its computed name (`awk` exact match) and that tarball's SHA-256 and size |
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
3. In a separate signing session: `minisign -S -s K -m lem-release.txt -t "lem-release v2 X.Y.Z"`.
4. `scripts/release-publish.sh` checks the remote tag against `SHA` again, then runs
   `gh release create --draft`, uploads and publishes from the maintainer's machine; publishing makes
   the release immutable and attested to that tag's commit. R-10 then runs.

No CI job holds write permissions or an OIDC token: CI can fail the comparison, nothing more.

### 5.5 Rotation and compromise

- **Planned, or `K` stolen while still held:** a release signed by `K` ships a binary pinning `{K'}`,
  plus an advisory (§10). Engines that have not updated still accept `K` (§3). R-12 tests this.
- **`K` lost:** restore the backup and rotate. **`K` and backup lost:** users reinstall with a new
  `install.sh` verified out of band.

Self-builders reproduce the official binaries from the source asset (§4.3); the shipped binary has no
unsigned install path, and tests use test-key releases (§11.1).

## 6. The installer

### 6.1 Form

The installer is Go in the verified binary (signatures, atomic `O_NOFOLLOW` writes, locking,
`systemctl --user`, all under Go tests). Its library takes every path and the `systemctl`/`loginctl`
runner as parameters, and nothing below `main` reads the environment, so unit tests use fakes (§11.1).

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

On failure the script never `rm -rf`s: it removes its files by name, or leaves them for
`lem install`, which removes marker-bearing `.staging-*` directories file by file. OpenSSL details
(`pkeyutl -rawin` [W 9] and friends) belong in the script's comments. **The verdict of
`pkeyutl -verify` is its exit status 0 and exactly the line `Signature Verified Successfully` on
its standard output, both required** (the exit status alone is not relied on; review
installer-release-1, S-3). Every download is bounded while it runs (`head -c`), because curl
before 8.4 ignores `--max-filesize` without a Content-Length and wget has no bound; and a redirect
to `http://` is refused for wget too, whose `--https-only` binds only recursive downloads (S-1,
S-2).

Under `curl … | sh` stdin is the script, never a terminal. **[amended 2026-11-29, v0.1.1]** The
terminal a person answers on may be the controlling terminal, `/dev/tty`, rather than stdin: when
stdin and stdout are not the same terminal, `lem install` and `lem enroll` open `/dev/tty`
read-write and, if it is a terminal, show the code, the approver's identity and every question
there and read the answers there, never from stdin (which `install.sh` replaces with `/dev/null`).
So `curl … | sh` run by a person at a terminal installs, enrols and starts Lem in one run; after
`yes` it may ask one more question there, whether to keep Lem running when the user is not logged
in, linger, whose default is yes (none with `--enable-linger`).
The consent question names the control plane's origin, the one thing in it known locally. Every
question discards what was typed before it (tcflush, as the consent always did), and Ctrl-C at a
question ends the run at once. `lem update` and `lem uninstall` keep the old rule (stdin and
stdout a terminal, else every question is no), so that a script's `</dev/null` still means no.
The intent is unchanged: a person at this machine's terminal sees who approved and types `yes`.
With no controlling terminal (CI, a service, `ssh host cmd` without `-t`, `setsid`) or one that
cannot be opened read-write or is not a terminal, enrollment and linger are non-interactive, as
before: without `--expect-issuer` and `--expect-account` the install stops at step 6, says Lem is
installed and one step is left, prints the one command that finishes it (absolute paths, the same
release directory), and exits with status 3, which `install.sh` reports as that state, not as a
failure. Status 3 means only that (and `--no-enroll`, or no control plane at all); an approver
not accepted at the terminal, or any other enrollment error, exits 1 with its reason. Safer
paths: fetch `install.sh` from a pinned commit, or check it
with `minisign -Vm install.sh -P <K>`, then run it. Wherever `install.sh` itself came from (lem.gg
or GitHub, Q3), it fetches the release from GitHub (or a mirror named by `LEM_DOWNLOAD_URL`, which
must be `https://`; integrity is the signature's).

### 6.3 Preflight (changes nothing)

- Refuse `euid` = 0. Require a user manager: `systemctl --user is-system-running` prints a state
  (`degraded` counts; the exit status does not) and `%t/systemd/private` exists, the engine's own
  check [V `internal/engine/resources/internal/tmux/provider.go:103-113`].
- **Resolve tmux once** to an absolute path, check ≥ 3.2 by running that path, and render it into
  both units; missing or too old: print the distro's install command and stop (ADR-0004 §11).
- Compare `HOME` and the `XDG_*` directories between the shell and `systemctl --user
  show-environment`; stop on any difference, since enroll and the unit must open the same state
  directory [V `internal/engine/devstate/dir.go:42-53`].
- **Refuse network file systems** for `HOME` and the state directory, by the file-system type in
  `/proc/self/mountinfo` (`nfs*`, `cifs`, `smb3`, `afs`, `ceph`, `fuse.sshfs`, `fuse.rclone`, …;
  `statfs` cannot tell FUSE file systems apart). Hosts sharing a home would share one identity (and
  supersede each other under ADR-0002 §7.2), one `current` symlink and one set of units (Q11).
- **Name check:** if another `lem` is on the shell's or the manager's `PATH` (the Lem editor ships
  one), warn which wins; units use absolute paths (Q12). Refuse if enrolled to another `cp_origin`.

### 6.4 `lem install`, step by step

Prompts have flags; in a non-interactive run a missing flag means "no".

1. Preflight (§6.3). `flock` `~/.local/lib/lem/.lock`.
2. Verify and stage the release (§5.2, §5.3); build `~/.local/lib/lem/V/` from the archive's
   allowlisted entries plus the manifest and signature (never by renaming the staging directory,
   which also holds the tarball).
3. **Render `V/units/`** (data from the signed tarball, so any binary renders any release's units,
   §8.1) with tmux's and `current/lem`'s absolute paths into a scratch directory, and verify (§8.6);
   a refusal changes nothing.
4. Switch `current` to `V` (a new symlink renamed over the old; the old target becomes `previous`),
   point `~/.local/bin/lem` at `current/lem` (if `~/.local/bin` is not on `PATH`, say so; never edit
   shell profiles), and rename the rendered `lem-tmux.service`, `lem-engine.service` and `tmux.conf`
   into `$XDG_CONFIG_HOME/systemd/user/` and `$XDG_CONFIG_HOME/lem/`. With `--ca-file F`, copy it to
   `$XDG_CONFIG_HOME/lem/ca.pem` (§12). `systemctl --user daemon-reload`.
5. `systemctl --user enable --now lem-tmux.service`.
6. Enroll (§7). Already enrolled to the same control plane: show `lem status` and continue.
7. Only once enrolled: `systemctl --user enable --now lem-engine.service`, then the health check
   (§8.4).
8. Linger: if off, explain that the engine and every shell stop at logout without it (ADR-0004 §11)
   and ask, with yes as the default (`[Y/n]`: the usual install is over SSH on a server, which
   must stay up after the person logs out; amended 2026-11-30). A person at a terminal pressing
   Enter consents; with no terminal the answer is still no. On `yes` (or `--enable-linger`), run `loginctl enable-linger` as the user (upstream
   polkit allows `set-self-linger` [W 10]); if a distribution refuses, print the `sudo` command.

### 6.5 Layout, archive handling and bookkeeping

| Path | What |
|---|---|
| `~/.local/lib/lem/` (0700) | `V/` per version (binary, `units/`, licences, the verified manifest and signature), `current`, `previous`, `install.json`, `.lock`, `.staging-*` |
| `~/.local/bin/lem` | symlink to `current/lem` |
| `$XDG_CONFIG_HOME/systemd/user/lem-{engine,tmux}.service` | rendered units |
| `$XDG_CONFIG_HOME/lem/{tmux.conf,ca.pem}` | config |
| `$XDG_STATE_HOME/lem/` | **the engine's** (ADR-0004 §8); the installer never writes there |

- **Archive:** entries are read only from the staged, hashed copy, and only regular files matching
  the allowlist **patterns** `lem`, `units/{lem-engine.service,lem-tmux.service,tmux.conf}`,
  `LICENSE`, `THIRD_PARTY_NOTICES.md`, `SOURCE` and `licenses/[a-z0-9][a-z0-9._-]{0,127}` (depth 1,
  so a new Go module's licence passes), with no `..`, absolute path, link or device, mode at most
  0755, 128 MiB in total. The names are frozen at v0.1.4: v0.1.0 to v0.1.3 shipped the engine unit
  under its earlier name, and v0.1.4 changed it together with the manifest's grammar (§5.2), so
  that no older updater meets a name it would refuse halfway.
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
- If `current` differs from the running engine's `/proc/<MainPID>/exe` (an update interrupted between
  switch and restart), `lem install` and `lem update` run the pending health check; every other
  command (`lem status`, `lem engine run`) only reports it.
- **Inside Lem** (`/proc/self/cgroup` in `lem-tmux.service` or `lem-engine.service`), `lem uninstall`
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
- On a machine still in the pre-v0.1.4 layout (§6.9), the old engine unit is stopped and disabled
  too, and its file and its versions' old templates are removed by the same rule.
- The state directory is kept. `--purge-state`, after a second confirmation and a reminder to remove
  the machine in the dashboard first (ADR-0002 §11), **renames** it to `lem.purged-<UTC time>` and
  prints the path. It deletes nothing, so the device private key stays on disk in the renamed
  directory until the owner deletes it.

### 6.9 Machines installed before v0.1.4

Until v0.1.4 the engine was called the agent, and a machine carries that name: the unit
`lem-agent.service` (macOS: the job `gg.lem.agent`, its plist `gg.lem.agent.plist`), the marker
`agent-stopped-itself` in the library, and version directories whose `units/` hold the old
template. `internal/install/legacy.go` takes a machine from there (it removes the pre-v0.1.4 names;
it goes after v0.2):

- Before an install or update changes anything, an old unit file that is not the installer's (its
  hash is not recorded: the user changed it) refuses the run, with what to do: left in place it
  would start the old engine beside the new one. So does a drop-in directory
  `lem-agent.service.d/` (Linux): the user's changes to the engine, which `lem-engine.service`
  would run without; the refusal says to move it to `lem-engine.service.d/`. launchd has no
  drop-ins: a changed plist is a changed file, which the hash finds.
- During the update, after the new units are placed and before the engine restarts: the old unit is
  stopped and disabled (`systemctl --user disable --now`; macOS: `launchctl bootout`), its file
  removed by its recorded hash, the old marker removed, `daemon-reload`. If the old engine was
  running or enabled (macOS: loaded), the new unit is enabled and started in its place, and the
  health check compares against the old engine's connection. `lem install` then enables and starts
  the engine as always, so on macOS an engine that was off in Login Items is started (the switch
  belonged to `gg.lem.agent`).
- Once the old unit is stopped and disabled, nothing in systemd or launchd says any more that it
  was on. So before stopping it the installer writes `engine-on-before-v0.1.4` in the library (a
  file, not a `pending` member: that would be a schema change, see `agent_off` below), and
  removes it once the new engine has started (or was left off in Login Items). A run killed
  anywhere in between leaves it, and the next `lem update` or `lem install` reads it, with or
  without the old unit file, and starts the new unit enabled; `lem uninstall` removes it. (The
  first fix derived the state from the version and the enrollment instead, and missed a kill
  between the stop and the removal of the old file.) A step follows each call that changes
  something (recorded, stopped, removed, retired, and on macOS the new plist placed), and a test
  kills the migration after every step, by install and by update, on both platforms, and requires
  exactly one enabled, running engine and no record left after the next run.
- The old unit runs `current/lem` with the old command word, and the update switches `current`
  before it retires that unit; in between, and after a kill or a reboot there, it starts the new
  binary. `cmd/lem/legacy.go` keeps the old spelling as a hidden alias of `lem engine run` (not in
  the usage or the help) that logs one line saying what started it and to run the installer again.
  It goes with `legacy.go`.
- Inside Lem (§6.7, the re-run outside the terminal) also counts the old unit's cgroup and, on
  macOS, `gg.lem.agent`'s PID among the ancestors.
- The tmux unit, the state directory (enrollment, device key, state, and on macOS the old log),
  `install.json` and every terminal stay. `lem-tmux.service`, `tmux.conf` and `gg.lem.tmux.plist`
  are byte for byte v0.1.3's (their comments keep the old word), so no "terminal server restart
  pending" note appears.
- A version from before v0.1.4 is never a rollback target (`--rollback`, or after a failed health
  check: the floor refuses, §8.3, and the new version stays, started again): its units carry the
  old names and its engine dials an endpoint the control plane no longer serves. When the new engine
  runs and only did not connect, the refusal names the likely cause, a control plane not yet on
  v0.1.4 (the engine connects when it is), and the run still exits non-zero: the installer cannot
  tell that from a release that cannot connect, and a 0 would tell a script the machine is healthy.
- `install.json` keeps the key `agent_off` (the macOS "off in Login Items" flag of an update in
  flight): the record is under the format rule and read with unknown members refused, so renaming
  the key would be a schema change that every older `lem` refuses.

## 7. Enrollment hand-off and the control-plane pin

- `lem install --cp <origin>` (or a prompt) runs the `lem enroll` flow unchanged (ADR-0002 §6): only
  `yes`, or both `--expect-issuer` and `--expect-account`, confirm [V `cmd/lem/enroll.go:37-48`].
  Without them a non-interactive install stops at step 6 and prints the exact `lem install --from …`
  command that resumes it (§6.2). `lem enroll`'s closing hint is a command that works verbatim: on
  a machine `lem install` set up, `systemctl --user enable --now lem-engine.service`; elsewhere, the
  `install.sh` line (it keeps the enrollment). Never a foreground `lem engine run`.
- The compiled-in default control plane is the hosted service, `https://app.lem.gg` (Q6, revised
  2026-11-29), used only to enrol an unenrolled machine when `--cp` is absent. The origin is stored as `cp_origin`, bound into every
  signed layout (ADR-0002 §5), and never changed by updates. Changing control plane is the manual
  steps `ErrRevokedState` points to [V `internal/engine/enroll/enroll.go:44-49`]: stop the engine,
  rename the state directory aside, `lem enroll --cp <new>`, start; terminals keep running.
- A private CA comes in by `--ca-file` (§6.4); TLS is always fully verified (ADR-0002 §7.1). The
  control plane never triggers or delivers updates.

## 8. Updates

### 8.1 One binary does the whole update

`lem update [--version vX.Y.Z] [--from DIR]` runs entirely in the installed (old) binary, under its
lock: verify with its pinned keys (§5.3), apply §8.2, stage `V/`, then §8.4. The new binary runs only
as the restarted unit. Its unit templates arrive as signed **data** (`units/`), rendered by the old
binary; the embedded copy [V `internal/engine/resources/internal/tmux/units.go:29`] serves only the
harness, and R-13 checks the two are identical.

What stays a cross-version contract is frozen at v0.1.0, with its extension points:

- the archive allowlist **patterns** (§6.5), so `licenses/` can grow;
- the manifest grammar v1 (§5.2): `format <kind>` is an open set, any other new line type is v2;
- the placeholders, exactly `@LEM_BIN@` and `@TMUX_BIN@`, in exactly two contexts: a whole
  `ExecStart=` word and a whole `Environment=` value, never in `tmux.conf`. A rendered file that
  still holds an `@…@` token, or a placeholder elsewhere, is refused (R-13);
- `install.json`, under the format rule (§8.3).

Anything beyond that is an ADR change and a manual `lem install` step in the release notes. I-15
runs the v0.1.0 updater against a later release.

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
  **Exempt:** `status.json` (no `schema` [V `internal/engine/devstate/status.go:39-45`]; lenient from
  now on), `journal.log` (read leniently [V `internal/engine/resources/state/journal.go:175-182`]),
  `identity.key` (fixed PKCS#8 [V `devstate/key.go:80-109`]), the `revoked` marker
  [V `devstate/enrollment.go:154`].
- **Readers tolerate a newer schema without rewriting it.** `state.json` already does: degraded,
  never renamed or rewritten [V `internal/engine/resources/state/store.go:126-133`]. Given a newer
  `enrollment.json`, `lem engine run` exits with a new status 4 ("written by a newer engine: run
  `lem update`"), listed in `RestartPreventExitStatus`. It already fails before writing anything
  (`LoadEnrollment` comes before `state.json` is opened [V `cmd/lem/engine.go:74-85`]); status 4 only
  stops the crash loop. `install.json`: as §6.5.
- **A migrating release writes its new schema at once.** There is no deferral: `enrollment.json` is
  rewritten at `auth.ok`, before `hello` [V `internal/engine/host/control.go:202-214`], so a
  deferral would make every migrating release carry the previous writer. A release that has
  migrated therefore cannot be rolled back automatically (Q14).
- **Consent before a format change.** Before switching anything, `lem update` compares V's `format`
  lines with the installed release's. If a known kind's schema changes, it says: "this update changes
  a persisted format and cannot be rolled back automatically; if this machine is reachable only
  through Lem, make sure you have another way in", and needs an interactive `yes` or
  `--accept-format-change`; non-interactive without the flag is refused.
- **Release rule:** a migrating release says so in its notes, and is first tried against the test
  control plane on a machine with another access path. Migrating releases are rare.
- **Rollback floor, read from disk** after the engine is stopped (§8.4): a target whose manifest does
  not read the schema on disk is refused. Read rather than recorded, it cannot go stale.
- **When the floor refuses:** the failed version stays `current`, and after
  `systemctl --user reset-failed lem-engine.service` it is started again, since it is the only binary
  that reads those files. `install.json` records "rollback refused: format change", and `lem status`
  and `lem update` say "update to V failed; cannot roll back across a format change; the fix is a
  newer release". **Honestly:** the data is safe, but if V cannot connect, a machine reachable only
  through Lem stays unreachable until someone with local or SSH access installs a fixed release.
  The consent above exists so that this is never a surprise.

### 8.4 Health check and automatic rollback

**Update sequence:** check format consent (§8.3); record whether the old engine is connected
(below); render `V/units/` into a scratch directory and verify it (§8.6), so a refusal leaves the
installation untouched; switch `current` to `V`; rename the rendered units into place and
`daemon-reload`; restart `lem-engine.service`; check health.

**Healthy**, within 60 s, means:

- `systemctl --user show lem-engine.service` reports `ActiveState=active` and `/proc/<MainPID>/exe`
  resolves into `V/`, with `NRestarts` unchanged for 20 s; and
- **if the old engine was connected**, the new one reaches `connected`. Without this, a release that
  cannot reach the control plane (a TLS regression, a 4003) would pass and strand a machine
  reachable only through Lem; blocking the control plane meanwhile only causes a reported rollback.

`connected` counts only if `status.json`'s `pid` equals the unit's `MainPID` at that moment, for
the old engine and the new one alike; its `since` must also be no earlier than the unit's
`ExecMainStartTimestamp`, with slack for clock steps (the pid is the real check). A killed engine
leaves its last word on disk [V `internal/engine/host/engine.go:181-187`, `:248-249`]; these
checks keep that stale `connected` from counting.

The engine retries network errors forever and exits only on revocation (status 3, reported, not
rolled back) [V `internal/engine/host/engine.go:188-230`], so an outage alone fails nothing.

**Rollback sequence** (failure, or `--rollback`), all in the old binary:

1. `systemctl --user stop lem-engine.service`, so nothing can migrate a file after the next step.
2. Check the floor on the files now on disk (§8.3); if it refuses, stop here (§8.3's end state).
3. Mark `V` failed, switch `current` back.
4. Re-render the **previous version's** `units/` over the files the update wrote (they are "ours" by
   recorded hash) and `daemon-reload`, so the old binary never runs under the new unit file.
5. `systemctl --user reset-failed lem-engine.service` (start limits apply to manual starts [W 18]),
   start, and **health-check the rollback** the same way; a failed rollback is reported as such.

### 8.5 Live terminals, and no automatic update

- Shells live in `lem-tmux.service`, which the engine unit `Wants=`/`After=` without `PartOf=`
  [V `units/lem-engine.service:13-16`]: an update restarts only the engine, shells survive (ADR-0004
  T4), connections end and browsers reconnect. Operations in flight end too (P6 will want to wait).
- A changed `lem-tmux.service` or `tmux.conf` is placed, but the running server is left alone:
  "terminal server restart pending: ends N terminals", restarted only by `--restart-terminals` and
  `yes` (§6.7 inside Lem).
- No timer, background download or CP-triggered update (Q4); `lem update --check` shows the latest,
  advisories go out as in §10.

### 8.6 Notes for the implementer

- **Placeholder escaping**, per its two frozen contexts (§8.1): an `ExecStart=` word is quoted, an
  `Environment=` assignment is quoted whole, and `%` is doubled in both.
- **Render, then verify, then switch:** render into a scratch directory under the units' real names
  (temporary names are not valid unit names) and run `systemd-analyze --user verify` on both
  together; only errors refuse. Unknown directives are only warnings, so templates stay within the
  oldest systemd in the §10 floor (249, Ubuntu 22.04 [A]).
- **Health check:** pid over `since` (§8.4); `since` is wall-clock milliseconds.
- **`install.json` after rollback:** if a newer binary rewrote it in a newer schema (a manual
  `lem install`, then a rollback), uninstall and `--rollback` from the old binary change nothing
  until a newer `lem` is current. Accepted.
- **Changing control plane** (§7): the new enrollment adopts the running sessions as recovered
  terminals (ADR-0004 §8), correct for the same local user.
- **I-15** needs a test-key build of the v0.1.0 commit: the production v0.1.0 binary pins only `{K}`
  and refuses test-key releases (R-11).
- **I-01** compares only entries owned by the throwaway UID: `/tmp` and `/dev/shm` change for other
  reasons.

## 9. Control plane for self-hosters (only if Q7 ships it)

Upgrade: stop, copy the database and the permit key, replace the files, start. No downgrade after a
migration (the store refuses a newer database [V `internal/cp/store/migrations.go:206-247`]):
rollback is restoring the copy, after which **every** machine raises `machine.clone_or_rollback`
(ADR-0002 §7.2). That trains owners to dismiss the one clone signal, so the procedure warns and says
to note which alerts followed the restore (dashboard labelling is LATER). Either side may be
upgraded first (§4.2), except across v0.1.4: machines reachable only through Lem first, then the
control plane, then the rest (`docs/operations/upgrade.md`, Upgrading to v0.1.4).

## 10. Platforms, distribution floor, advisories

| Platform | v0.1.0 | Notes |
|---|---|---|
| Linux amd64, arm64, with a user manager, tmux ≥ 3.2 and OpenSSL ≥ 3.0 | **Yes** | E.g. Debian 12+, Ubuntu 22.04+, RHEL-family 9+, current Fedora [A]. Excludes RHEL 8, Debian 11, Ubuntu 20.04 (Q9) |
| WSL2 with systemd enabled | Best effort | systemd is the default only for current Ubuntu from `wsl --install` [W 11]. systemd services do not keep a WSL instance alive and an idle instance stops after `instanceIdleTimeout` (15 s; −1 disables) [W 11, W 12]: the installer explains the Windows-side setting and never edits it. Linger does not change that |
| No user manager (most containers, WSL without systemd) | No | Refused at preflight (ADR-0004 T35) |
| macOS | Yes: Apple silicon, macOS 15 or later, with a GUI login | Two LaunchAgents in `gui/<uid>` (ADR-0008); no notarization: ADR-0008 §3 supersedes Q5's premise |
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
| R-13 | The tarball's `units/` equal the binary's embedded templates byte for byte; a template with an unknown `@…@` token, or a placeholder outside an `ExecStart=` word or `Environment=` value (in `tmux.conf`, `WorkingDirectory=`), is refused before anything is switched | One template source; frozen placeholders and contexts |

### 11.3 Installer and update (real `systemd --user`, §11.5)

| ID | Attack or case, expected result | Control |
|---|---|---|
| I-01 | Before the run, list every path outside `HOME` the throwaway user can write (`find / -xdev -writable`, run as that user); after it, no entry owned by that UID has changed except the linger file and the user manager's runtime files. No sandbox: `ProtectSystem=` is unavailable in a user manager [W 13]. As root the installer refuses | Nothing outside `HOME`; no root |
| I-02 | A test-build hook kills the installer after each step of §6.4 and of §8.4's sequences → the next run converges; `current` always names a complete version; no unrecorded file is left | Write-ahead record; renames |
| I-03 | Re-install of the same version: no file rewritten, both units' `MainPID` unchanged; a user-edited unit is reported and kept | Idempotency |
| I-04 | Uninstall with canaries in `~/.local/lib/lem/`, `~/.config/systemd/user/`, `~/.lem/`, `~/.tmux.conf`, `~/.ssh/authorized_keys`, a modified unit, a foreign `~/.local/bin/lem`, and `~/.local/lib/lem` replaced by a symlink → all survive, the symlinked case refuses. With `install.json` edited to list `~/.ssh/authorized_keys` (hash matching) → it survives. `--purge-state` → the state directory is renamed, nothing deleted | Computed deletion set; no recursive delete; purge by rename |
| I-05 | Linger: non-interactive without `--enable-linger`, and `no` → absent; `yes`, or Enter at a terminal, → present; uninstall disables only what it enabled; a denying polkit policy → command printed, nothing else run | Consent |
| I-06 | Non-interactive without both `--expect-*` → no machine, engine never started, the resume command printed; `lem install` again resumes. Enrolled to another `cp_origin` than `--cp` → refused | Enrollment never automatic; pin |
| I-07 | Shell and manager differ in `HOME` or an `XDG_*` → stops before writing. `HOME` on NFS → refused. Another `lem` earlier on `PATH` → warned | Preflight |
| I-08 | Older signed version, or same version with other hashes → refused; `--allow-downgrade` non-interactively → refused | Downgrade |
| I-09 | A release whose `lem-engine.service` template differs from the installed binary's → after `lem update` the new text is placed | Templates as signed data |
| I-10 | Update, let the new version rewrite every persisted file with a bumped schema, force the rollback → refused by the floor, the failed version stays current, `lem status` reports it; with unchanged schemas → the old version starts with every resource row and the revocation list intact. A new engine that migrates while crash-looping is caught: the engine is stopped before the floor is read. After a refused floor, a V that had hit its start limit is started again (`reset-failed`). An old binary given a newer `enrollment.json` exits 4 and is not restarted. A release whose `format` lines change: non-interactive without `--accept-format-change` → refused before anything changes; interactive → the warning and prompt appear, and `no` changes nothing | Format rule; consent; floor after stop; tolerant readers |
| I-11 | A test release that exits 1 at once → rolled back (after `reset-failed`), old version healthy, shell alive. A release whose unit file the old binary cannot run under (an extra `ExecStart` argument) → rolled back with the old units re-rendered, old version healthy. A release that never connects while the old one was connected → rolled back; the old engine killed with `SIGKILL` beforehand, leaving a stale `connected`, does not make it pass. CP stopped before the update → no rollback. A rollback target that also fails → reported as a failed rollback | Health check (pid and time); old units restored; rollback health |
| I-12 | Update with a live terminal: shell PID survives; `lem-tmux.service`'s `MainPID` unchanged even when `tmux.conf` changed | Engine-only restart |
| I-13 | `lem uninstall` and `lem update --restart-terminals` typed inside a Lem terminal complete (via the transient unit), with nothing half-removed | Transient-unit re-run |
| I-14 | Self-hosted CP with a private CA via `--ca-file`: enroll and connect succeed; without it the engine refuses the certificate (N-14); with `LEM_CA_FILE` set as well, that file wins | CA file read by the engine; precedence |
| I-15 | A test-key build of the v0.1.0 commit updates to a test-key "next" release built from a later commit, with changed units, one more `licenses/` file, one more `format` kind and an `install.json` schema bump → placed, healthy, and rolled back cleanly on a forced failure. A "next" manifest declaring `lem-release v2` → refused | Frozen contract and its extension points (§8.1) |

### 11.4 Unit templates under a real `systemd --user`

| ID | Check | Fails if |
|---|---|---|
| S-01 | `systemd-analyze --user verify` passes on the rendered units, including a tmux path with a space | A bad template or escaping |
| S-02 | Shell PIDs are in `lem-tmux.service`'s cgroup; `systemctl --user restart lem-engine.service` (`KillMode=control-group` by default [W 15]) leaves them alive and removes the attach clients | Shells under the engine; `PartOf=` added |
| S-03 | Stopping the engine removes `%t/lem` and leaves `%t/lem-tmux/tmux.sock`; stopping lem-tmux removes `%t/lem-tmux` [W 13], terminals become `unavailable` and no tmux server appears | Shared runtime directory; missing `-N` |
| S-04 | `NoNewPrivs: 1` for the engine, `0` for a Lem terminal's shell, where a root-owned setuid test helper runs with euid 0 | NNP removed from the engine, or added to lem-tmux (it would break `sudo` in every terminal) |
| S-05 | An engine exiting 1 at once ends `failed` with `Result=start-limit-hit` within 60 s and stays stopped; one exiting 3 or 4 is not restarted | The template's `StartLimitIntervalSec=60`, `StartLimitBurst=5` (§12); `RestartPreventExitStatus` |
| S-06 | At boot with linger, lem-tmux starts before the engine, which reports terminals available within 10 s | `After=`; reconciliation |
| S-07 | Sessions are real PAM sessions (`machinectl shell` or `su -l` with `pam_systemd` [A]) ended by `loginctl terminate-user`: with linger, units keep running and start at boot without a login; without it they stop; `host.linger` follows (0004 implementation notes D10) | Linger as documented |
| S-08 | A `~/.tmux.conf` canary is not read; the engine's tmux client is the server unit's binary | `-f`; one resolved tmux path |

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
- **Required code and template changes:**
  - `lem-engine.service`: `Environment=LEM_TMUX_BIN=@TMUX_BIN@` (S-08); `StartLimitIntervalSec=60`,
    `StartLimitBurst=5` (S-05); `RestartPreventExitStatus=3 4` (§8.3).
  - `lem-tmux.service` must **not** gain `NoNewPrivileges` (S-04).
  - The engine reads `$XDG_CONFIG_HOME/lem/ca.pem` when present; `LEM_CA_FILE` stays and wins when
    set [V `internal/engine/tlstrust/tlstrust.go:31-51`] (§6.4, I-14).
  - Exit 4 on a newer `enrollment.json`; lenient `status.json` (§8.3).
  - The templates also ship in the tarball (§4.1); `lem enroll`'s hint (§7).
- **Future conflict:** NNP on the engine blocks rootless Podman's setuid helpers; revisit in P6.
- **Text aligned:** ADR-0002 §6 names the command `lem enroll` (v0.1.4).
- **Operations:** about 20 minutes per release, on a maintainer machine whose Docker disk is tight.

## 13. Deferred from v0.1.0

- **SBOMs:** nothing consumes them yet; licence files ship in every tarball.
- **A `cosign` bundle:** the release attestation already covers every asset; keyless signing pays
  only when enforced 2-of-2 with minisign (LATER).
- **The GHCR image:** verifying it needs its whole filesystem and configuration checked against a
  specification, and a pull by tag verifies nothing.
- **Grammar checks in the shell** (the signed content is the maintainer's); **`--from URL`**
  (`--from DIR` covers mirrors and tests).
- **Dashboard reproducibility as a gate:** the maintainer signs a local build; CI's dashboard
  comparison is informational until it is proven reproducible.

## 14. Alternatives rejected

- **An unverified `curl | sh`** (ADR-0001 defect 8); **a shell-only installer** (the earlier
  incident's class); **`.deb`/`.rpm`, an own repository, Homebrew** (root installs, a second signing
  infrastructure); **Snap, Flatpak** (confinement breaks shells, tmux sockets, loopback dials);
  **the engine in a container** (it must own the user's shells); **`go install`**.
- **Keyless Sigstore as the only root:** a compromised workflow or account signs too, and enforcing
  it brings trusted-root rotation and online TUF into every engine. **A key in CI secrets:** the root
  collapses to CI. **CI builds, maintainer signs:** the tag could move while CI held write tokens.
- **TUF:** freeze and remote revocation at the cost of several roles and keys; revisit with more
  maintainers or mirrors. **GPG, X.509 code signing:** heavier for nothing minisign lacks.
- **The new binary placing its own templates** (an exec and lock contract between versions);
  **deferred migration** (§8.3); **an unsigned `--local-build` path**; **`systemd-detect-virt` as
  the test guard** (§11.1); **auto-update, CP-pushed updates, an embedded dashboard**.
- **LATER:** a Rekor-logged keyless signature enforced alongside minisign; an update timer; macOS;
  the image.

## 15. Questions for the owner, and the answers

Each had a recommended default; the ADR is written for the default. **The owner answered on
2026-11-28:** `install.sh` and the public signing key are also served from `https://lem.gg` (Q3,
below); Linux only in v0.1.0 (Q5); no auto-update (Q4); keep the `lem` name with the preflight
warning (Q12); control-plane artifacts are shipped (Q7); the default everywhere else (Q1, Q2, Q6,
Q8 to Q11, Q13, Q14). Each answer is marked **Answer** after its question.

**What serving from lem.gg does and does not protect (Q3), plainly.** lem.gg is an S3 bucket behind
CloudFront, deployed by a pipeline of its own (`docs/release/README.md` §4); it serves the bytes
itself and never redirects. **Open owner decision:** whether that deploy, and the homepage's copy of
the key, can be changed from the GitHub account that publishes releases is not settled. Until it is
decided and recorded here, lem.gg is not called a second channel anywhere user-facing.

- It **does not** make a first `curl -fsSL https://lem.gg/install.sh | sh` safer. That fetch is
  protected by TLS to CloudFront and nothing else, as the GitHub fetch is by TLS to GitHub. It
  **adds** parties that can substitute the script, and a substituted script can pin any key and run
  anything as the user: whoever controls the AWS account (the bucket, the distribution), lem.gg's
  DNS and its registrar (and, through DNS validation, its certificate), and the homepage's deploy
  pipeline and its credentials.
- It **does** give a second place to read the key, `https://lem.gg/lem-release.pub`, committed in
  the homepage's own repository, not copied from the release. A user who compares it with the key in
  this repository's README before running a checked `install.sh` (`minisign -Vm install.sh -P`) is
  protected against a party who controls only one of the two places. **That holds only if lem.gg's
  deploy and its key copy cannot be changed from the GitHub account that publishes releases**; if
  the homepage is deployed by GitHub Actions of the same account, lem.gg is no independent channel
  and the §3 statement stands: every place the key is published sits behind one account.
- It **does** keep lem.gg's users on the last good script if only the GitHub account is
  compromised: the deploy verifies `install.sh` against the homepage's own key copy and refuses one
  that pins another key, and an attacker without `K` cannot sign one. GitHub's users are not
  protected by this; lem.gg's users are exposed to an AWS or DNS compromise that GitHub's are not.
- It does nothing against a stolen `K` or a compromised maintainer machine (§3).
- GitHub stays the other channel: `install.sh` and `.minisig` are release assets, and the key is in
  the repository and its README, so the two can be compared.

1. **Signing key: how many, where kept, where used.** *Default:* one pinned key, an encrypted backup
   offline in a separate place, signing on the maintainer's machine in a session separate from the
   build. That keeps the key out of build processes only; a compromised machine gets the key, the
   builds and the publish token alike (§3). *If two pinned keys:* see §5.1; either one stolen is
   enough. *If a hardware-held key:* the key is out of a compromised machine's reach (the builds are
   not), and the format and `install.sh`'s verifier change to what the device supports (for example
   `ssh-keygen -Y sign` with `ed25519-sk`). **Answer:** the default.
2. **Succession: who can sign if the maintainer is unavailable?** *Default:* nobody; releases stop,
   and installed engines keep working. *If a second person:* they hold the backup and know the
   ceremony; the key's exposure doubles. **Answer:** the default (nobody).
3. **Where `install.sh` is served, and a key channel outside GitHub.** *Default:* the repository
   (`raw.githubusercontent.com`), and the ADR says plainly that no channel outside the GitHub
   account exists. *If a separately hosted website and DNS (or a keyoxide-style proof) publishes the
   key:* first installs gain an independent check for users who compare it; a redirect host alone
   adds a party that can substitute the script and no protection. **Answer:** both: `install.sh` and the key
   are also served from `https://lem.gg` (S3 behind CloudFront, its own deploy), and GitHub stays the
   other channel; what that protects is stated above this list.
4. **Auto-update.** *Default:* none in v1. *If an opt-in timer:* §8 runs unattended, so the health
   check and rollback must first have been exercised by hand across two releases, and Q14 applies.
   **Answer:** no auto-update.
5. **macOS.** *Default:* not in v0.1.0. *If in:* the Apple Developer Program (USD 99/year [A]) for
   notarization and an ADR-0004 amendment for launchd. **Answer:** Linux only in v0.1.0.
6. **Default control plane in the installer.** *Default:* none until Lem Cloud is deployed (P7).
   *If one:* `lem install` suggests it and still asks. **Answer:** the default (none), revised on
   2026-11-29 once the hosted service was deployed: **the hosted service, `https://app.lem.gg`, is
   the default.** Without `--cp`, `lem install` and `lem enroll` enrol an unenrolled machine there,
   saying so on one line first (no prompt); an existing enrollment wins; `--ca-file` needs an
   explicit `--cp`; `--no-enroll` installs without enrolling. One constant, `DefaultCPOrigin` in
   `internal/engine/enroll/enroll.go` (implementation notes §Q).
7. **Control-plane artifacts in v0.1.0.** *Default:* ship `lem-control_V_linux_amd64.tar.gz` with
   §9's upgrade procedure, because no hosted control plane exists and an engine release is otherwise
   unusable outside the owner's own deployment. *If none:* the manifest holds engine and source only,
   §9 is dropped, and self-hosters build from source. *If an image as well:* §13's verification
   requirement comes back. **Answer:** shipped (`lem-control_V_linux_amd64.tar.gz`, no image).
8. **Compatibility window.** *Default:* until 1.0, both sides keep every control-protocol version
   shipped since v0.1.0. *If shorter (say, the last N releases):* old engines get 4003 "update
   required" after N releases, which with manual updates will happen in the field. **Answer:** the
   default.
9. **Distribution floor.** *Default:* a user manager, tmux ≥ 3.2, OpenSSL ≥ 3.0 for the bootstrap
   (Debian 12, Ubuntu 22.04, RHEL 9 and later [A]). *If older systems:* tmux 3.2 still excludes
   RHEL 8; OpenSSL 1.1 hosts would use the manual minisign path. **Answer:** the default; the
   floor is tested on Debian 12, Ubuntu 22.04 and AlmaLinux 9 (`scripts/installer-test.sh`).
10. **Advisory channel and dashboard nagging.** *Default:* GitHub Security Advisories and release
    notes; `lem update --check`; no nagging. *If the dashboard warns about outdated or affected
    engines:* the control plane needs public release data (an outbound fetch that air-gapped
    self-hosts must be able to turn off), never as an update source. **Answer:** the default.
11. **Shared or network home directories.** *Default:* refused at preflight. *If supported:* state
    and the version symlink must be keyed per host (for example by `/etc/machine-id`), a change to
    ADR-0004 §8. **Answer:** the default (refused).
12. **The `lem` name.** The Lem editor also installs `lem`. *Default:* keep the name, warn at
    preflight. *If renamed:* every unit, doc and command changes before v0.1.0, and never after.
    **Answer:** keep `lem`, with the preflight warning.
13. **Corresponding Source for the dashboard's npm dependencies.** *Default:* the source asset holds
    the lockfile with integrity hashes, pointing at the npm registry. *If owner or counsel want
    them bundled:* the source asset grows by the pnpm store. **Answer:** the default.
14. **Migrating releases cannot be rolled back automatically** (§8.3). *Default:* accepted, with the
    format-change warning and an explicit `yes` or `--accept-format-change`; a failed migrated
    release on a machine reachable only through Lem needs local or SSH access to fix. This also
    binds Q4: an unattended update can never pass that consent, so it would have to skip migrating
    releases. *If rollback across formats is wanted:* every migrating release carries the previous
    schema's writer and defers its migration until it is healthy, the dual-writer contract this ADR
    removed. **Answer:** accepted (the default).

---

## 16. Development images of main (amended 2026-12-09)

The project publishes a second kind of artifact besides releases: an image of the control plane
for each commit of main, so that the hosted service's staging instance runs main's newest green
commit by itself and production takes exactly the bytes staging ran (`docs/operations/staging.md`).
Releases are unchanged: §5's key, manifest and ceremony, and Q7's answer (a release ships
`lem-control_V_linux_amd64.tar.gz`, no image).

- **What:** `.github/workflows/publish-main.yml`, on a push to main only, builds the image from
  source with `deploy/bin/lem-build-image` and pushes it as
  `ghcr.io/lem-app/lem-control:main-<full commit>`, and under no other tag (no `latest`, `main` or
  version). Its labels say "Unsupported development build of main. Not a release. Releases:
  github.com/lem-app/lem/releases", and `org.lem.release.signed="no: built from source"`.
- **Signed:** cosign keyless. The certificate names the workflow file on `refs/heads/main` of
  `lem-app/lem`, the commit and the push trigger; the signature is in Sigstore's public log; no key
  is stored. The instances verify it with a cosign pinned by version and SHA-256
  (`deploy/pins.env`), without a token, before they pull by digest. GitHub's artifact attestations
  were rejected for this: `gh attestation verify` needs a GitHub token unless a bundle is fetched
  beforehand.
- **Not §13's deferred image:** that one would be a release for anyone to run. This one is for the
  project's own instances. Its trust is CI's: whoever controls main or this workflow controls the
  image, which is why production changes only by a person's `lem-promote`, after staging ran it.
  §14's objection to keyless signing as the root of releases still stands for releases.
- **Green, with reused suites (the lead's decision, 2026-12-09):** staging and `lem-promote` take a
  commit only with the full tier green on it, by release-check's table (`deploy/bin/lem-green`,
  checked against `scripts/ci-full-green.sh --want`). A suite main's run skipped because its pull
  request ran it green on the same tree (`reuse.yml`) counts only in a workflow that may be reused
  (never e2e, the dashboard or the licence headers), in the run's first attempt, with no attempt of
  any of its listed jobs failed or cancelled; anything else is refused. This trusts main's own run
  of `reuse.yml` for the skip and does not prove it again (no token, no copy of
  `scripts/ci-reuse.sh`): that independent proof stays `release-check.yml`'s, which every tagged
  release passes. A staging that could deploy no commit after most merges would be of no use.

## Appendix A. Lookups (2026-11-28)

W 3 GitHub immutable releases and `gh release verify-asset` (notes editable, release deletable,
attestation on publish). W 4 GitHub artifact attestations. W 5–7 minisign releases (0.12), format
page, `aead.dev/minisign`. W 8 go.dev/blog/rebuild. W 9 OpenSSL 3.0 pkeyutl(1). W 10 systemd
`login1.policy`. W 11–12 Microsoft WSL systemd and wsl-config. W 13, 15, 18 systemd.exec(5),
systemd.kill(5), systemd.unit(5). W 14 GitHub-hosted runners. W 17 Podman `--systemd`. W 19 GitHub
REST releases (`make_latest`). W 21 GitHub rulesets. W 20 `go help build` and W 22
systemd-detect-virt(1), as checked by review 1. Still assumed: systemd's default start limits and
the 249 floor, Docker's mounts for a systemd container, PAM sessions in CI, tmux across client and
server binaries, the distribution versions in §10, the Apple fee.
