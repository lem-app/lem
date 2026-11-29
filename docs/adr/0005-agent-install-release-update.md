# ADR-0005: Agent installation, releases and updates

- **Status:** Proposed
- **Date:** 2026-11-28
- **Deciders:** project owner
- **Depends on:** ADR-0001 (defect 8: the installer does not verify signatures), ADR-0002 (enrollment,
  `cp_origin`, TLS trust), ADR-0004 (units, state directory, privilege model)
- **Settled, not revisited here** ([`PLAN.md`](../reorientation/PLAN.md) decision 9, ADR-0004 §11):
  the installer runs `loginctl enable-linger` only after explicit consent; the same local user is the
  owner on the local socket; tmux prefix and copy-mode stay enabled; `systemd --user` is required
  for terminals, with no fallback (ADR-0004 §15 Q2).

Evidence marks, as in ADR-0002 and ADR-0004:

- **[V `path:line`]**: verified by reading this repository at `15547a6`.
- **[W n]**: checked on the web on 2026-11-28; sources are listed in Appendix A.
- **[A]**: assumed; each [A] that matters has a test (§10) or is settled in the installer spike.

## 1. Context

Today the agent runs only inside the test harness. Nothing is released, nothing is signed, and no
code places the units:

- The unit templates are embedded in the agent (`tmux.Units`) with `@LEM_BIN@` and `@TMUX_BIN@`
  for "the installer" to fill in; "nothing here installs it"
  [V `internal/agent/resources/internal/tmux/units.go:19-29`, `units/lem-agent.service:4-6`].
- The harness runs them through `e2e/userd`, which models `ExecStart`, `RuntimeDirectory`,
  `Restart`, `RestartSec` and `RestartPreventExitStatus` and nothing else
  [V `e2e/userd/main.go:16-34`; 0004 implementation notes G6]. Start limits, `RuntimeDirectory`
  removal, `NoNewPrivileges`, ordering, `KillMode` and linger have never run under a real user
  manager (PLAN, P2 row).
- Upstream BitBang's `install.sh` was not imported [V `THIRD_PARTY_NOTICES.md` §1.1], and its
  release endpoints (`/install`, `/firmware/`, `internal/control/releases/`) were deleted
  [V `docs/fork/UPSTREAM.md:273-274`]. ADR-0001 defect 8 therefore has no code to fix; it is a
  design to write.
- `lem` has `version` set by `-ldflags -X main.version` [V `cmd/lem/main.go:35-36`]; `lem-control`
  has no version at all [V `cmd/lem-control/main.go`].
- The control plane serves the dashboard and the resource-frame runtime from two directories,
  `dashboard_dir` and `runtime_dir` [V `internal/cp/config/config.go:112-117`,
  `example.json:10-11`]; nothing is embedded.
- The agent reads two environment variables that no unit sets: `LEM_CA_FILE`, the extra CA for a
  self-hosted control plane [V `internal/agent/tlstrust/tlstrust.go:31-34`], and `LEM_TMUX_BIN`
  [V `cmd/lem/agent.go:109`].

A previous installer test in this project destroyed data in a developer's real `HOME`, and the
installer's own uninstall then turned out to `rm -rf` a directory it had not verified as its own.
Hence the containment rule (PLAN, Working rules) and the uninstall rules in §6.7.

## 2. Decision (summary)

1. **Artifacts.** Per release, from one tag: an agent tarball per Linux arch (amd64, arm64), a
   control-plane tarball per arch (binary plus dashboard and runtime directories), a multi-arch
   control-plane OCI image, a source tarball, SBOMs, and one signed manifest listing all of them.
2. **Versions.** SemVer `vX.Y.Z` (0.y.z before 1.0), one version for agent and control plane per
   tag. Compatibility is the negotiated control protocol (ADR-0004 §9), never version equality.
3. **Hosting.** GitHub Releases on `lem-app/lem` with immutable releases on, and GHCR for the image.
   No own package repository, no own update server.
4. **Reproducible.** Go binaries and tarballs are bit-for-bit reproducible from the tag; the
   maintainer rebuilds before signing.
5. **Signing.** The trust root that every installer and updater **enforces** is a pinned set of two
   offline minisign (Ed25519) keys. Every release is **also** signed keylessly with Sigstore from
   the release workflow and carries GitHub artifact attestations; those are for humans, CI and
   transparency, and are not required by the agent in v1.
6. **Installer.** A verified binary installs itself: `lem install`. A short POSIX `install.sh`
   only fetches and verifies the release (OpenSSL ≥ 3.0 checks the minisign signature) before it
   executes anything. User-level only: no root, no sudo, no system files.
7. **Enrollment.** `lem install` hands off to the existing `lem enroll` flow and starts the agent
   only once enrollment has been confirmed locally. The control plane is chosen explicitly
   (`--cp`) and pinned in `enrollment.json`; it is never the update source.
8. **Updates.** Manual `lem update`, with the same verification, a downgrade refusal, a health
   check and an automatic rollback to the previous version. Only `lem-agent.service` is
   restarted; the terminal server is restarted only with explicit consent. No auto-update in v1.
9. **Platforms.** Linux (including WSL2 with systemd enabled, best effort) in the first release.
   macOS and native Windows are out of scope.
10. **Tests.** Every control below has a test that fails without it; installer runs happen only in
    containers or VMs, and the test entry point refuses to run anywhere else.

## 3. Threats

| Adversary | Can | Cannot (control) | Residual |
|---|---|---|---|
| Compromised download host, CDN or mirror | Serve any bytes; withhold new releases (freeze); serve an older signed release | Make the installer or updater accept unsigned or altered bytes (§5.3) | Freeze. On a **first** install, an older signed release (§6.2 prints its version and date). Updates refuse it (§8.2) |
| Network attacker on the download path | The same as the host, given broken TLS | The same | The same |
| Compromised release workflow, action or runner | Build and upload malicious artifacts with a valid Sigstore signature | Get a minisign signature: the maintainer's rebuild does not match (§5.4) | None for artifacts. A malicious **commit** reproduces faithfully; review is the control |
| Compromised maintainer GitHub account | Change `install.sh` and docs in the repo; create releases | Sign a release (the keys are offline); alter a published release (immutable) | First installs that fetch the altered `install.sh` (§6.2). Existing installs are unaffected |
| Stolen minisign key | Sign a release | Deliver it without one of the positions above. Hide it: it has no Sigstore log entry from the release workflow, which R-10 and any `cosign`/`gh` check reveal | Until rotation (§5.5), agents that have not updated accept it; the agent does not check the log in v1 |
| Compromised control plane | Owner authority (ADR-0002 §3) | Install or replace the agent binary: updates never come from the CP (§7) | Code execution as the owner through terminals, which ADR-0002 already states |
| Same local UID | Anything (ADR-0004 §10) | — | Out of scope: it can replace the binary directly |

## 4. Artifacts and versions

### 4.1 What a release contains

All assets of release `vX.Y.Z` (`V` = `X.Y.Z`):

| Asset | Contents |
|---|---|
| `lem_V_linux_{amd64,arm64}.tar.gz` | `lem`; `LICENSE`; `THIRD_PARTY_NOTICES.md`; `licenses/` (the `third_party/` texts and each linked Go module's licence); `SOURCE` (tag, commit and the source asset's name) |
| `lem-control_V_linux_{amd64,arm64}.tar.gz` | `bin/lem-control`; `share/dashboard/` (the Vite build); `share/runtime/` (`internal/control/web`, with its vendored xterm); the same licence files plus the dashboard's npm licences |
| `ghcr.io/lem-app/lem-control:V` | Multi-arch image holding the tarball's files at the paths `example.json` uses (`/usr/share/lem-control/…`). Referenced by digest in the manifest |
| `lem-V-src.tar.gz` | `git archive` of the tag plus `go mod vendor`, so the Go part of the Corresponding Source is self-contained. npm packages are pinned by `pnpm-lock.yaml` integrity hashes |
| `*.spdx.json` | One SPDX SBOM per binary and one for the dashboard build |
| `lem-release.txt` | The manifest (§5.2) |
| `lem-release.txt.minisig` | Its minisign signature: the enforced one (§5.1) |
| `lem-release.txt.sigstore.json` | Its Sigstore bundle from the release workflow |

GitHub also creates a release attestation when an immutable release is published, and the
workflow attests every asset with `actions/attest` [W 3, W 4].

**The dashboard stays separate files, not embedded.** The control plane already serves
`dashboard_dir` and `runtime_dir`, and the image packs them; embedding would couple the Go build to
the pnpm build for no new property, because the manifest signs the tarball that holds both.

### 4.2 Version scheme

- SemVer 2.0 tags `vX.Y.Z`; prereleases `vX.Y.Z-rc.N` are signed the same way, marked prerelease
  on GitHub, and never chosen by `lem update` unless named with `--version`.
- `lem version` and a new `lem-control version` print the version and the commit
  (`runtime/debug.ReadBuildInfo`, `vcs.revision`). `dev` builds have no version and cannot update
  (§5.6).
- Agent and control plane share the tag but are deployed independently. A control-plane release
  never drops a control-protocol version that the previous agent release speaks (ADR-0004 §9
  negotiation), so control planes can be upgraded first and agents can lag one release.
- **The first release freezes wire v1's `auth.*`, `hello` and `hello_ack`** [V ADR-0004 §9,
  `0004-agent-resources-execution-and-local-api.md:893-897`]. Anything still to change there must
  land before `v0.1.0`.

### 4.3 Reproducibility

- Go: `CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=V"` with the toolchain
  pinned by image digest, as `docker/go.Dockerfile` already pins it. Go ≥ 1.21 builds reproducibly
  given the same source, and `CGO_ENABLED=0 -trimpath` removes the host as an input [W 8]. The
  agent does not need cgo: account lookups already go through `getent`
  [V `internal/agent/resources/internal/tmux/cwd.go:92-111`].
- Tarballs: GNU tar `--sort=name --mtime=@$SOURCE_DATE_EPOCH --owner=0 --group=0 --numeric-owner`,
  `gzip -n`, with `SOURCE_DATE_EPOCH` = the tagged commit's time.
- Dashboard: pinned Node image digest and `pnpm install --frozen-lockfile`, as
  `web/dashboard/Dockerfile` does. Its reproducibility is [A]; R-08 (§10.2) must pass before the
  first release, because an unreproducible dashboard is an unverified one.
- The OCI image is not required to be bit-for-bit reproducible. The manifest names its digest, and
  R-09 checks that its files equal the control-plane tarball's.

### 4.4 Hosting

GitHub Releases on the public `lem-app/lem` repository, with **immutable releases** enabled: once a
release is published its tag cannot move and its assets cannot be modified or deleted [W 3]. The
image goes to GHCR. Sigstore's public-good instance (and its transparency log) is what GitHub uses
for public repositories; private repositories get GitHub's instance without a log [W 4], so this
design assumes the repository is public at the first release (Q6).

No mirror, CDN or update server of Lem's own is needed: integrity comes from the signature, not
the host, so any mirror is acceptable and `lem update --from DIR|URL` takes one (§8.1).

## 5. Signing and verification

### 5.1 Keys and what each signature is for

- **Enforced root: minisign.** Two Ed25519 key pairs, `K1` (signing) and `K2` (standby), generated
  in one ceremony and kept offline in two separate places (Q1). Both public keys are pinned in
  `internal/release/keys.go`, in `install.sh`, in the security page and in every release's notes.
  minisign is chosen over plain Ed25519 because anyone can check a release with the standard tool,
  and its signed *trusted comment* carries the version [W 6]. Lem verifies it with its own strict
  code (the ADR-0002 §5 Ed25519 rules), not a library: the format is a fixed binary layout,
  `Ed25519(BLAKE2b-512(file))` plus a global signature over `signature ‖ trusted comment` [W 6].
  `aead.dev/minisign` (MIT) [W 7] serves only as a second implementation in the vector tests.
- **Additional: Sigstore keyless.** The release workflow signs the manifest with `cosign sign-blob
  --bundle` under its GitHub OIDC identity (cosign v3, whose default output is the Sigstore bundle
  [W 1, W 2]) and attests every asset. That gives a public log entry per release and a check that
  needs no Lem key. Anyone can verify:

  ```sh
  cosign verify-blob lem-release.txt --bundle lem-release.txt.sigstore.json \
    --certificate-identity "https://github.com/lem-app/lem/.github/workflows/release.yml@refs/tags/vV" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
  gh release verify-asset vV lem_V_linux_amd64.tar.gz --repo lem-app/lem
  ```

- **Why the agent does not require the Sigstore signature in v1.** A keyless signature proves "the
  release workflow ran on this tag", which a compromised workflow or account also produces; only
  the offline key adds the maintainer's rebuild. Requiring Sigstore as well would make a stolen
  minisign key insufficient on its own, but it would put `sigstore-go`, a trusted root that Sigstore
  rotates (cosign v3 moved to TUF-distributed trusted roots and signing configs for exactly that
  reason [W 2]) and, for freshness, online TUF fetches into every agent. Revisit once offline
  verification against an embedded trusted root is shown to survive a Sigstore key rotation
  (LATER, §12).

### 5.2 The manifest

`lem-release.txt` is ASCII, LF line endings, at most 16 KiB, in this exact grammar (a text format,
so that `install.sh` can read it without a JSON parser):

```text
lem-release v1
version X.Y.Z
commit <40 lower-case hex>
date YYYY-MM-DD
file <64 lower-case hex sha256> <decimal size> <name>      (one or more)
image ghcr.io/lem-app/lem-control@sha256:<64 hex>          (zero or more)
```

- The first four lines appear once each, in this order; `file` names match
  `^[a-z0-9][a-z0-9._-]{0,127}$` and are unique. Any other line, a duplicate, a CR or trailing
  whitespace rejects the manifest.
- The trusted comment must be exactly `lem-release v1 X.Y.Z`, with the manifest's version. A
  signature over one release's manifest therefore cannot be paired with another's.
- The signature is verified over the exact bytes **before** the manifest is parsed, and every
  downloaded file is hashed against it **before** it is opened (ADR-0002 §8.3's order).

### 5.3 What is verified, by whom

| Step | Verifier | Checks, all required |
|---|---|---|
| Bootstrap (`install.sh`) | OpenSSL ≥ 3.0 (`dgst -blake2b512`, `pkeyutl -verify -rawin` for Ed25519 [W 9]) | Signature algorithm `ED` (prehashed; legacy `Ed` refused); key ID in the pinned set; signature over BLAKE2b-512 of the manifest; global signature over signature ‖ trusted comment; trusted comment; tarball SHA-256 and size |
| `lem install`, `lem update` | The Go verifier in the running, already-verified binary | All of the above against the keys compiled into it, plus the manifest grammar, os/arch selection, the downgrade rule (§8.2) and the tarball allowlist (§6.4) |
| CI after publishing (R-10) | `cosign`, `gh`, `minisign`, `install.sh` on a fresh runner | Every signature on the published release, with the production keys |

### 5.4 Release ceremony

1. The maintainer pushes a tag `vX.Y.Z` from the trunk.
2. `release.yml` (permissions `contents: write`, `id-token: write`, `attestations: write`,
   `packages: write` [W 4]) builds in the pinned images, writes `lem-release.txt`, signs it with
   cosign, attests the assets, pushes the image by digest and creates a **draft** release.
3. The maintainer runs `scripts/release-verify.sh vX.Y.Z` in a container on their own machine: it
   downloads the draft, rebuilds from the tag, compares every hash in the manifest with the
   rebuild (R-08), checks the cosign bundle's identity, and only then prints the manifest.
4. The maintainer signs it: `minisign -S -s K1 -m lem-release.txt -t "lem-release v1 X.Y.Z"`,
   uploads the `.minisig` and publishes. The release becomes immutable.
5. R-10 runs against the published release.

### 5.5 Rotation and compromise

- **Planned rotation:** a release signed by `K1` ships a binary pinning `{K2, K3}`. Agents that
  install it trust only the new set; `K1` is retired.
- **`K1` stolen or lost:** the next release is signed by `K2` and pins `{K2, K3}`; a security
  advisory tells users to update. Agents that have not updated still accept `K1` until they do,
  which is the residual in §3. Nothing remote can revoke a key in an agent (no TUF; §12).
- **Both keys lost:** a new key set can only reach users through a manual reinstall with the new
  `install.sh`, verified out of band. Keeping `K2` separate from `K1` is what avoids this.

### 5.6 Self-builders and self-hosters

- A self-hosted control plane does **not** need a self-built agent: the official agent works with
  any control plane (`--cp`, §7).
- A self-builder can check that the official binaries are the source by running
  `scripts/release-build.sh vX.Y.Z` and comparing with the manifest.
- A self-built agent pins whatever keys it is built with (`-ldflags -X …releaseKeys=…`); with none
  it is a dev build. `lem install --local-build DIR` installs it without a signature, saying so,
  and `lem update` on a dev build refuses (reinstall instead). Signing one's own releases with
  one's own minisign key and building with that key pinned gives the same update path as upstream.

## 6. The installer

### 6.1 Form

The installer is a subcommand of the verified binary: `lem install`, `lem update`,
`lem uninstall`. Go code can verify signatures, write files atomically with `O_NOFOLLOW`, take a
lock and drive `systemctl --user`, and it is covered by Go tests; a shell installer can do none of
that reliably. The binary already embeds the unit templates it places.

`install.sh` exists only because a first install must verify something before executing it. It is
short, static and release-independent, lives in the repository, and pins the same keys.

### 6.2 `install.sh` (bootstrap)

1. Refuse `id -u` = 0. Refuse anything but Linux on `x86_64` or `aarch64`.
2. Require `curl` or `wget`, `openssl` ≥ 3.0, `sha256sum`, `tar`, `gzip`; name the package to
   install if one is missing, and stop.
3. In a fresh `mktemp -d` (mode 0700), download `lem-release.txt` and its `.minisig` from
   `https://github.com/lem-app/lem/releases/latest/download/` (or the release `LEM_VERSION`
   names), verify them (§5.3), print the version and date, then download the tarball the manifest
   names for this arch and check its hash and size.
4. Extract only `lem` and execute `./lem install --release-dir <tmp>`, passing its own flags
   through. `lem install` re-verifies everything with the Go verifier.

The documented paths are `curl -fsSLO …/install.sh`, read it, `sh install.sh`; or the manual one:
`minisign -Vm lem-release.txt -P <K1>`, `sha256sum -c`, `./lem install`; or the `cosign`/`gh`
commands of §5.1. The trust for a first install is the channel that delivered `install.sh` (§3).

### 6.3 `lem install` on Linux, step by step

Interactive by default; every prompt has a flag for non-interactive use, and a missing flag in a
non-interactive run means "no", never "yes".

1. **Preflight, changing nothing.** Refuse `euid` = 0. Require a running user manager
   (`systemctl --user is-system-running` answers, and `%t/systemd/private` exists, which is the
   agent's own check [V `internal/agent/resources/internal/tmux/provider.go:103-113`]) and tmux
   ≥ 3.2 (ADR-0004 §1), or print the distro's install command and stop (ADR-0004 §11).
   Read `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME` from `systemctl --user
   show-environment`; if they differ from the invoking shell's, stop and say so, because `lem
   enroll` in the shell and `lem agent run` in the unit must open the same state directory
   [V `internal/agent/devstate/dir.go:42-53`] and `%E` must be where `tmux.conf` goes.
2. **Lock.** `flock` on `~/.local/lib/lem/.lock`; a second installer waits or exits.
3. **Verify** the release (§5.3) and **stage** it in `~/.local/lib/lem/V.tmp-<random>/`, then
   rename it to `~/.local/lib/lem/V/`.
4. **Switch** `~/.local/lib/lem/current` to `V` (a new symlink renamed over the old one; the
   previous target becomes `previous`) and point `~/.local/bin/lem` at `current/lem`. If
   `~/.local/bin` is not on `PATH`, print that; do not edit shell profiles.
5. **Place** from the embedded templates, each written to a temporary file and renamed:
   `$XDG_CONFIG_HOME/systemd/user/lem-tmux.service` (`@TMUX_BIN@` = tmux's absolute path),
   `lem-agent.service` (`@LEM_BIN@` = the absolute path of `current/lem`), and
   `$XDG_CONFIG_HOME/lem/tmux.conf`. With `--ca-file F`, copy it to `$XDG_CONFIG_HOME/lem/ca.pem`
   and write the drop-in `lem-agent.service.d/10-lem-ca.conf` with
   `Environment=LEM_CA_FILE=%E/lem/ca.pem`. `systemctl --user daemon-reload`.
6. **Start the terminal server:** `systemctl --user enable --now lem-tmux.service`.
7. **Enroll** (§7). If the machine is already enrolled, show `lem status` and continue.
8. **Start the agent** only once enrolled: `systemctl --user enable --now lem-agent.service`, then
   the health check of §8.3.
9. **Linger.** If `loginctl show-user -p Linger` says no, explain that without it the agent and
   every shell stop at logout (ADR-0004 §11), and ask. Only on `yes` (or `--enable-linger`) run
   `loginctl enable-linger` as the user. Upstream polkit allows that for oneself by default
   (`set-self-linger`: yes for any, inactive and active [W 10]); if a distribution's policy
   refuses, print `sudo loginctl enable-linger $USER` for the human and continue.
10. **Record** `~/.local/lib/lem/install.json` last: every path written with its SHA-256, the
    installed version, whether this installer enabled linger, and the drop-ins it wrote.

### 6.4 Layout and archive handling

| Path | What | Owner |
|---|---|---|
| `~/.local/lib/lem/` (0700) | `V/` per version (the binary, the licence files, the verified manifest and signature), `current`, `previous`, `install.json`, `.lock` | installer |
| `~/.local/bin/lem` | symlink to `current/lem` | installer |
| `$XDG_CONFIG_HOME/systemd/user/lem-{agent,tmux}.service`, `lem-agent.service.d/10-lem-ca.conf` | units | installer |
| `$XDG_CONFIG_HOME/lem/{tmux.conf,ca.pem}` | config | installer |
| `$XDG_STATE_HOME/lem/` | identity, enrollment, `state.json` | **the agent**, never the installer (ADR-0004 §8) |

At most two versions are kept (`current`, `previous`). Tarball entries are read only after the
hash matches, and only regular files whose names are on an allowlist, with no `..`, absolute path,
link or device entry, mode at most 0755 and 128 MiB in total; anything else rejects the release.

### 6.5 What the installer never does

- Run as root, call `sudo` or `su`, install packages, or write outside `$HOME` (the linger file is
  written by logind, not by Lem).
- Execute or extract anything before its signature and hash pass.
- Enable linger, restart `lem-tmux.service`, or complete enrollment without explicit consent.
- Follow a symlink it did not create, or overwrite a file whose hash differs from `install.json`
  (a user-edited unit is reported with a diff and kept unless `--force` and `yes`).
- Delete a directory recursively, or touch `~/.lem/`, `~/.tmux.conf`, shell profiles or
  `$XDG_STATE_HOME/lem/` (except `--purge-state`, §6.7).
- Contact anything but the release host and, during enrollment, the chosen control plane. No
  telemetry.

### 6.6 Idempotency and interruption

- Re-running `lem install` for the installed version verifies every recorded file, repairs a
  missing one, reports a changed one (§6.5), restarts nothing if nothing changed and skips
  enrollment if `enrollment.json` exists (`lem enroll` refuses then anyway
  [V `internal/agent/enroll/enroll.go:46`]).
- Every step is either a rename or idempotent, and `install.json` is written last. An interrupted
  run leaves the previous installation intact or the new one complete; the next run removes only
  `~/.local/lib/lem/*.tmp-*` directories that it can identify as its own staging (a marker file
  inside, owned by the user).

### 6.7 Uninstall

`lem uninstall` stops and disables both units. Stopping `lem-tmux.service` ends every terminal, so
it is said and confirmed first. Then:

- It removes exactly the files listed in `install.json` whose hash still matches, one by one, and
  then each directory only if it is empty (`rmdir`). Changed or unknown files are listed and kept.
- It removes `~/.local/bin/lem` only if it is a symlink into `~/.local/lib/lem/`.
- It runs `loginctl disable-linger` only if `install.json` says this installer enabled it, and
  only after asking, since other services may need linger.
- The state directory is kept: it holds the machine's identity. `--purge-state` removes it after
  a second confirmation, telling the owner to remove the machine in the dashboard first
  (ADR-0002 §11). Re-enrolling later creates a new machine.

## 7. Enrollment hand-off and the control-plane pin

- `lem install --cp <origin>` (or a prompt) runs the in-process `lem enroll` flow unchanged
  (ADR-0002 §6): the device code is shown, the approver is displayed, and only `yes` or both
  `--expect-issuer` and `--expect-account` confirm [V `cmd/lem/enroll.go:37-48`]. A
  non-interactive install without both stops after step 6 and prints the `lem enroll` command;
  installation never completes an enrollment by itself.
- **No compiled-in default control plane** while none is deployed (PLAN P7). The origin is always
  typed or passed, and shown back before the device code is requested. A default for Lem Cloud is
  Q5.
- **Pinning.** The origin is stored as `cp_origin` in `enrollment.json` and bound into every
  signed layout (ADR-0002 §5), so the agent can only ever authenticate to that control plane.
  Changing control plane means re-enrolling with the state directory moved aside. Updates never
  change it.
- **Self-hosted control plane.** The same flow with `--cp https://lem.internal.example`. With a
  private CA, `--ca-file` makes both enrollment and the unit trust it (§6.3 step 5); TLS is
  verified in full either way (ADR-0002 §7.1) and there is no switch to turn verification off.
- **The control plane is never an update source.** It neither triggers nor delivers updates. The
  dashboard shows the `agent_version` each machine reports in `hello` (ADR-0004 §9).

## 8. Updates

### 8.1 `lem update`

`lem update [--version vX.Y.Z] [--from DIR|URL]` fetches the manifest, verifies it with the keys
in the **running** binary (§5.3), applies §8.2, stages and switches as in §6.3 steps 3–4, replaces
any unit or `tmux.conf` whose template changed (only when its hash still matches `install.json`),
runs `daemon-reload`, restarts `lem-agent.service` and runs the health check. `lem update --check`
only reports the latest version and its date. `lem update --rollback` switches to `previous`.

### 8.2 Downgrade protection

- A manifest whose version is lower than the installed one is refused. So is the installed
  version with different hashes, which means a botched release or key misuse.
- An explicit downgrade needs `--version` with `--allow-downgrade` and an interactive `yes`; it is
  refused non-interactively. `--rollback` to the retained `previous` is allowed, because it was
  verified when it was installed and is a local choice.
- Rollback never restores state files. If a release changes the `state.json` schema, an older
  binary runs degraded with `newer_schema` and never rewrites the file (ADR-0004 §8), which is
  safe; the release notes say so. Restoring a state backup would trip clone detection by design
  (ADR-0002 §7.2).

### 8.3 Health check and automatic rollback

After the restart, the new agent is healthy when, within 30 s, `systemctl --user show
lem-agent.service` reports `ActiveState=active`, `/proc/<MainPID>/exe` resolves into the new
version's directory, and `NRestarts` stays unchanged for 20 s. Otherwise `current` goes back to
`previous`, the agent is restarted, and the failure is reported; the failed version is kept for
diagnosis and marked in `install.json`. Reaching the control plane is **not** part of health: an
outage must not roll an update back. Exit status 3 (machine removed,
[V `cmd/lem/agent.go:143-145`]) is reported as such, not rolled back.

### 8.4 Live terminals

- Shells live in `lem-tmux.service`, which the agent unit `Wants=` and `After=` without `PartOf=`
  [V `units/lem-agent.service:13-16`]. An update restarts only the agent: shells survive (ADR-0004
  T4); attachments and connections end and browsers reconnect (ADR-0004 §8).
- If a release changes `lem-tmux.service` or `tmux.conf`, the files are replaced but the running
  server is left alone; `lem update` reports "terminal server restart pending: ends N terminals",
  and only `--restart-terminals` with `yes` restarts it.
- tmux itself is a distribution package; Lem neither updates nor pins it.

### 8.5 No automatic update in v1

No timer, no background download, no CP-triggered update. An unattended update is a restart the
owner did not see, and the rollback path should first be exercised by hand across real releases.
`lem status` and the dashboard show the running version; `lem update --check` shows the latest. An
opt-in `lem-update.timer` running `lem update` is a small later addition (Q3).

## 9. Platforms

| Platform | First release | What it needs |
|---|---|---|
| Linux amd64, arm64 with a `systemd --user` manager | **Yes** | This ADR |
| WSL2 with systemd enabled | Best effort, documented, not gated | systemd is the default only for current Ubuntu from `wsl --install`; elsewhere `[boot] systemd=true` in `/etc/wsl.conf` [W 11]. systemd services do not keep a WSL instance alive, and an idle instance stops after `instanceIdleTimeout` (15 s by default; −1 disables) [W 11, W 12]: an agent there stops when the last WSL terminal closes unless the owner changes `.wslconfig` on the Windows side, which the installer explains and never edits. Linger does not change that |
| Linux without a user manager (most containers, WSL without systemd) | No | Refused at preflight (ADR-0004 §4.1.1 and T35: no fallback) |
| macOS | No | A launchd LaunchAgent pair instead of the units, a runtime directory where there is no `XDG_RUNTIME_DIR`, and an ADR-0004 amendment, because its tmux provider requires `systemd --user`. Distribution outside a terminal also needs Apple notarization (Q4) |
| Native Windows | No | No tmux; terminals would need a different provider (ADR-0004 §4) |

## 10. Tests

### 10.1 Rules

- Each test names the control it protects and must fail with that control removed (PLAN).
- **Containment.** Installer runs happen only in a disposable container or VM. The test entry
  point (`scripts/installer-test.sh`) exits before running anything else unless
  `systemd-detect-virt --container` or `--vm` succeeds and `HOME` is a directory it has just
  created for a throwaway user. Test G-1 checks the guard. Its containers, networks and volumes carry
  the harness label (`org.lem.harness`) so that `scripts/e2e-clean.sh` finds them, and the script
  removes its images when it ends.
- Signed test releases use a **test key set** compiled into test builds only; the production keys
  are exercised by R-10 alone.

### 10.2 Release and verification (Go tests plus `install.sh` against shared vectors)

`protocol/release-v1-vectors.json` holds manifests, signatures and tarballs made with real
minisign 0.12 [W 5] and test keys; the Go verifier, `aead.dev/minisign` and `install.sh` must give
the same verdict on each.

| ID | Attack, expected result | Control |
|---|---|---|
| R-01 | One byte changed in the tarball, the manifest or the trusted comment → refused before extraction; the install tree is byte-identical afterwards | Hash and signature checks; verify before extract |
| R-02 | Signature by a key outside the pinned set; a pinned key ID with another key's signature; legacy `Ed` algorithm; a valid signature whose trusted comment names another version → refused | Key set; algorithm; comment binding |
| R-03 | Manifest grammar vectors (CR, trailing space, a duplicate or unknown line, duplicate file names, a bad name, 16 KiB + 1) → refused, and nothing is parsed before the signature passes | Strict manifest |
| R-04 | A signed release whose tarball has `../x`, an absolute path, a symlink, a hard link, a device, a name off the allowlist, or 128 MiB + 1 → refused | Archive allowlist |
| R-05 | A manifest without this arch's file, or an amd64 tarball offered to arm64 → refused | os/arch selection |
| R-06 | Official build refuses a release signed by a self-builder's key; a self-built binary refuses an official release; a dev build's `lem update` refuses | Key set compiled into the binary |
| R-07 | `install.sh` without `openssl` ≥ 3.0 stops without executing anything; as root it stops | Bootstrap preconditions |
| R-08 | CI builds the tag twice in different directories and on two runners: every tarball and binary hash is identical. With the dashboard build made non-deterministic on purpose, the comparison fails | Reproducibility (the ceremony's premise) |
| R-09 | The image's files equal the control-plane tarball's | Image tied to the signed tarball |
| R-10 | After publishing: on a fresh runner `install.sh` with the production keys installs the release; `minisign -V`, `cosign verify-blob` with the identity of §5.1 and `gh release verify-asset` pass; re-uploading an asset is refused by GitHub | The release as shipped; immutability |

### 10.3 Installer behaviour (real `systemd --user`, §10.5)

| ID | Attack or case, expected result | Control |
|---|---|---|
| I-01 | `lem install` as root → refuses. A `sudo` shim on `PATH` records zero calls in every test. A file-system diff of everything outside the test `HOME` (except `/proc`, `/sys`, `/run/user/<uid>`, the linger file) is empty | No privilege |
| I-02 | Fault injection (a test-build hook) kills the installer after each step of §6.3 → the next run converges; `current` always names a complete version; the agent starts | Rename ordering; manifest last |
| I-03 | Re-install of the same version: no file rewritten (mtimes), `MainPID` of both units unchanged. A user-edited unit is reported and kept | Idempotency; no silent overwrite |
| I-04 | Uninstall with canaries in `~/.local/lib/lem/`, `~/.config/systemd/user/`, `~/.lem/`, `~/.tmux.conf`, a modified unit, `~/.local/bin/lem` pointing elsewhere, and `~/.local/lib/lem` replaced by a symlink to a canary directory → every canary survives and the symlinked case refuses. The state directory survives without `--purge-state` and `yes` | Manifest-only deletion; no recursive delete (the earlier incident's bug class) |
| I-05 | Linger: non-interactive without `--enable-linger`, and interactive `no` → no linger file. `yes` → present. Uninstall disables it only if the installer enabled it. A polkit policy that denies → the command is printed, nothing else runs | Consent (PLAN decision 9) |
| I-06 | Non-interactive install without both `--expect-*` → no machine and `lem-agent.service` never started; interactive `y` → denied (N-06/N-07 at install level) | Enrollment never automatic |
| I-07 | Shell environment with a different `XDG_STATE_HOME` from the user manager's → install stops before writing | Same state directory for enroll and unit |
| I-08 | `lem update` to an older signed version, and to the same version with other hashes → refused; with `--allow-downgrade` non-interactively → refused; `--rollback` → allowed | Downgrade rule |
| I-09 | Update with a live terminal: the shell PID survives, and `lem-tmux.service`'s `MainPID` is unchanged even when the new release changes `tmux.conf` (reported pending) | Agent-only restart |
| I-10 | Update to a signed test release whose agent exits 1 at once → rolled back, the old version running, the shell alive. With the control plane stopped, an update does **not** roll back | Health check; CP not part of health |
| I-11 | Self-hosted CP with a private CA via `--ca-file`: enroll and connect succeed; without it the agent refuses the certificate (N-14) | CA delivered to the unit |

### 10.4 Unit templates under a real `systemd --user`

| ID | Check | Fails if |
|---|---|---|
| S-01 | `systemd-analyze --user verify` passes on the rendered units | A template is invalid |
| S-02 | Shell PIDs are in `lem-tmux.service`'s cgroup. `systemctl --user restart lem-agent.service` (default `KillMode=control-group` kills the unit's whole cgroup [W 15]) leaves them alive and removes the attach clients | Shells under the agent; `PartOf=` added |
| S-03 | Stopping the agent removes `%t/lem` and leaves `%t/lem-tmux/tmux.sock`; stopping lem-tmux removes `%t/lem-tmux` [W 13], terminals become `unavailable`, and no tmux server appears (T9 for real) | Shared runtime directory; missing `-N` |
| S-04 | `NoNewPrivs: 1` in the agent's `/proc/<pid>/status`; `0` in a Lem terminal's shell, where a root-owned setuid test helper runs with euid 0 | `NoNewPrivileges` removed from the agent, or added to lem-tmux (it would break `sudo` in every terminal) |
| S-05 | An agent that exits 1 at once ends `failed` with `Result=start-limit-hit` within 60 s, and is not restarted after that; one that exits 3 is not restarted at all. The template sets no limits, so the manager's defaults apply [W 18]; with `RestartSec=2` whether they trip is [A]. If they do not, the template gains `StartLimitIntervalSec=`/`StartLimitBurst=` and this test pins them | A crash loop that never stops; `RestartPreventExitStatus=3` for real (G5 checks only the text) |
| S-06 | At boot with linger, lem-tmux starts before the agent, and the agent's first inventory reports terminals available within 10 s | `After=`; reconciliation of a not-yet-ready socket |
| S-07 | With linger, units keep running after the user's last session ends and start at boot without a login; without linger they stop at logout; `host.linger` follows (0004 implementation notes D10) | Linger semantics as documented to the owner |
| S-08 | A `~/.tmux.conf` canary is not read (T10 for real); the agent uses the tmux binary the server unit runs | `-f`; tmux path consistency (§11) |

### 10.5 Where a real `systemd --user` comes from, and what each place proves

- **CI, GitHub-hosted `ubuntu-24.04`.** Each job is a fresh VM [W 14] with systemd as PID 1 and
  passwordless sudo [W 14]. The job uses sudo only for fixtures: it creates a throwaway user
  without sudo rights, starts that user's manager (`systemctl start user@<uid>.service`), installs a
  root-owned setuid helper for S-04, and runs the control plane and fake OIDC issuer from
  `e2e/compose.yaml` in Docker. The installer then runs as the throwaway user with
  `XDG_RUNTIME_DIR=/run/user/<uid>`, which is how others drive a user manager on these runners
  (they report needing a short wait after `enable-linger`) [W 16, A]. **Proves:** real cgroups,
  `KillMode`, `RuntimeDirectory`, `NoNewPrivileges`, start limits, Ubuntu's polkit decision on
  `enable-linger`, and the effect of linger across sessions. **Cannot prove:** a reboot (the job
  cannot reboot its VM), a PAM login over SSH, other distributions.
- **Systemd containers, locally and in CI.** Images for Debian 12, Ubuntu 24.04 and Fedora with
  systemd as PID 1 (Podman's `--systemd=always`, which mounts a writable cgroup v2 tree and tmpfs
  on `/run` [W 17]; Docker needs equivalent mounts [A], settled in the spike). The `HOME` is
  inside the container by construction. **Proves:** boot ordering and linger at boot (a container
  restart is a boot), and the distribution matrix. **Cannot prove:** behaviour that depends on
  the host kernel or a real seat (polkit for active sessions, suspend), SELinux on a real host.
- **A VM before the first release.** One run in a local cloud-image VM covers what neither proves:
  a real reboot and an SSH login session. It is a release-checklist item, not a gate on every
  change.

## 11. Consequences

- **New code:** `internal/release` (manifest, minisign verifier, keys, archive reader),
  `lem install|update|uninstall`, `lem-control version`, `install.sh`, `release.yml`,
  `scripts/release-build.sh`, `scripts/release-verify.sh`, `scripts/installer-test.sh`, and
  vectors. ADR-0001 defect 8 closes with R-01 to R-07.
- **Template changes this ADR requires:**
  - `lem-agent.service` gains `Environment=LEM_TMUX_BIN=@TMUX_BIN@`. Today the agent uses the tmux
    on the user manager's `PATH` [V `cmd/lem/agent.go:109`] while the server unit runs an absolute
    `@TMUX_BIN@` [V `units/lem-tmux.service:20`]; a different client binary can fail to talk to the
    server [A]. S-08 tests it.
  - `LEM_CA_FILE` reaches the unit only through the installer's drop-in (§6.3 step 5); without it a
    self-hosted control plane with a private CA works for `lem enroll` in a shell and fails in the
    unit.
  - `lem-tmux.service` must **not** gain `NoNewPrivileges`, although the agent unit has it
    [V `units/lem-agent.service:28`]: its children are the user's shells. S-04 pins both.
- **The first release freezes wire v1** (§4.2).
- **`status.json` is decoded with `DisallowUnknownFields`** [V `internal/agent/devstate/status.go:63`]:
  any field added later makes an older `lem status` fail after a rollback. The health check
  therefore uses systemd's view, not `status.json`.
- **Text to align:** ADR-0002 §6's approval-page warning says "`lem-agent enroll`"
  [V `0002-identity-enrollment-and-connection-permits.md:314`]; the command is `lem enroll`.
- **Operations cost:** a ceremony of about 15 minutes per release by the key holder, and two
  offline key copies to keep.
- **Corresponding Source:** every release has a source asset. Operators of a modified control
  plane owe their users its source under AGPL §13; Lem's own control plane should link the
  source of the version it runs (P7).

## 12. Alternatives rejected

- **`curl | sh` that downloads and runs the binary with no signature check.** Upstream's state
  (ADR-0001 defect 8).
- **A shell-only installer.** No atomic writes, locking or manifest-based uninstall that can be
  tested; the earlier incident came from exactly that class.
- **Distribution packages (`.deb`/`.rpm`), an own APT/RPM repository, Homebrew.** Root installs and
  system units, while the agent is user-level by design (ADR-0004 §11); a repository is a second
  signing infrastructure. Revisit if users ask.
- **Snap or Flatpak.** Confinement conflicts with spawning login shells, tmux sockets in
  `$XDG_RUNTIME_DIR` and loopback dials owned by other UIDs.
- **The agent in a container.** It must run as the user on the host to own the user's shells
  (ADR-0004 §11).
- **`go install`.** Unsigned, unversioned toolchain; fine for contributors, not a supported path.
- **Keyless Sigstore as the only root.** A compromised workflow or account signs too; requiring
  it in the agent brings trusted-root rotation and online TUF into every agent (§5.1).
- **minisign key in CI secrets.** Collapses the root to CI trust while losing the public log.
- **TUF (`go-tuf`) for the agent.** It solves freeze and remote key revocation, at the cost of
  several roles and their keys for a one-maintainer project. Revisit with more maintainers or
  mirrors.
- **GPG, X.509 code-signing certificates.** Heavier key management, or a CA bill, for nothing
  minisign lacks here.
- **Auto-update in v1** (§8.5). **CP-pushed updates** (§7).
- **Embedding the dashboard in `lem-control`** (§4.1).
- **LATER, not rejected:** requiring a Rekor-logged Sigstore signature from the release workflow in
  addition to minisign, once offline verification against an embedded trusted root is proven
  across a Sigstore rotation; an opt-in update timer; macOS.

## 13. Open questions for the owner

1. **Key custody (risk appetite).** Two offline minisign keys on encrypted media in two places,
   used only in the §5.4 ceremony, versus a key in CI secrets (no ceremony, CI-level trust).
   *Recommendation:* offline, two keys, separate places; the ceremony is about 15 minutes.
2. **Where `install.sh` is served (names).** From the repository via `raw.githubusercontent.com`
   at a tag, or behind a short Lem URL. *Recommendation:* the repository now; a Lem redirect once
   the website exists. Either way the pinned keys are published in the repository and the
   release notes for out-of-band checks.
3. **Auto-update (risk appetite).** *Recommendation:* manual `lem update` only in the first
   release; an opt-in timer once two releases have been updated and rolled back by hand.
4. **macOS (cost).** Needs the Apple Developer Program (USD 99/year) for notarization [A] and an
   ADR-0004 amendment for launchd. *Recommendation:* not in the first release.
5. **A default control plane in the installer (product).** *Recommendation:* none until Lem Cloud
   is deployed (P7); then offer it as a suggestion that the user still confirms.
6. **Repository visibility at the first release (accounts).** The design assumes `lem-app/lem` is
   public, so Sigstore's public log and attestations apply [W 4]. *Recommendation:* public by
   `v0.1.0`; if it stays private, the minisign path is unaffected but the transparency log is lost.

---

## Appendix A. Lookups (2026-11-28)

| # | Source | Used for |
|---|---|---|
| W 1 | docs.sigstore.dev/cosign/verifying/verify | `verify-blob --bundle --certificate-identity --certificate-oidc-issuer` |
| W 2 | blog.sigstore.dev/cosign-3-0-available (2025-10-08); github.com/sigstore/cosign/releases (v3.1.6, 2026-11-25) | Bundle format default; TUF-distributed trusted root and signing config by default |
| W 3 | docs.github.com: immutable releases; changelog 2025-10-28 (GA); cli.github.com `gh release verify-asset` | Tag and assets locked on publish; release attestations; asset verification |
| W 4 | docs.github.com: artifact attestations, concept and how-to | `actions/attest@v4`, required permissions; public repos use Sigstore public good with a log, private ones GitHub's instance without |
| W 5 | github.com/jedisct1/minisign/releases | Latest version 0.12 |
| W 6 | jedisct1.github.io/minisign | Prehashed `ED` format, trusted comment and global signature, key ID |
| W 7 | pkg.go.dev/aead.dev/minisign | MIT Go implementation with trusted comments |
| W 8 | go.dev/blog/rebuild (2023-08-28) | Reproducible Go builds with `CGO_ENABLED=0 -trimpath` |
| W 9 | docs.openssl.org/3.0/man1/openssl-pkeyutl | `-rawin` required for Ed25519 verify; `-sigfile` |
| W 10 | systemd `src/login/org.freedesktop.login1.policy` (main) | `set-self-linger` defaults: yes, yes, yes |
| W 11 | learn.microsoft.com/windows/wsl/systemd | systemd default only for current Ubuntu; services do not keep WSL alive |
| W 12 | learn.microsoft.com/windows/wsl/wsl-config | `instanceIdleTimeout` 15000 ms, −1 disables |
| W 13 | freedesktop.org systemd.exec(5) | `RuntimeDirectory=` under `$XDG_RUNTIME_DIR`, removed on stop by default |
| W 14 | docs.github.com: GitHub-hosted runners (concept and reference) | Fresh VM per job; passwordless sudo on Linux |
| W 15 | freedesktop.org systemd.kill(5) | `KillMode=control-group` default |
| W 16 | lists.podman.io thread (2021-01-10) | User manager on hosted runners: linger, wait, `XDG_RUNTIME_DIR` |
| W 17 | Podman `--systemd` option docs (Debian sources, podman 5.4.2) | `always`; writable cgroup v2 and tmpfs mounts |
| W 18 | freedesktop.org systemd.unit(5) | Start limits default to the manager's `DefaultStartLimit*`; a unit over the limit is not restarted any more; `%t` = `$XDG_RUNTIME_DIR`, `%E` = `$XDG_CONFIG_HOME` for the user manager |

Assumed and to settle in the installer spike: whether systemd's default start limits stop a
fast-failing agent with `RestartSec=2`, Docker's mounts for a systemd container, Ubuntu 24.04's polkit decision for a user
without an active session, tmux client/server behaviour across binaries, dashboard build
reproducibility, and the Apple fee.
