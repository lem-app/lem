# Releasing Lem

The maintainer's runbook: the release key, the per-release steps, and how `install.sh` and the release key reach `https://lem.gg`. Nothing here runs in CI with a
write token: CI rebuilds and compares (`release-check.yml`) and checks what was published
(`release-verify.yml`); signing and publishing happen on the maintainer's machine.

Everything that builds runs in the pinned containers (`docker/release.Dockerfile`); the host needs
Docker, `git`, `gh` and `minisign`, and runs no code of the repository.

## 1. The release key

The release key `K` has the key ID **`7203A5CFE7822481`**. Its public half is `lem-release.pub` at
the repository root, the one entry of `pinnedKeys` in `internal/release/keys_production.go`, the
`release_key` line of `install.sh`, and the "Release key" section of `README.md`;
`lem version --keys` of a production build prints `7203A5CFE7822481`. The secret half is a
password-encrypted file on the maintainer's machine and an offline backup; it is in no repository
and no container.

A tree that pins no key (a fork without its own) verifies no release: `install.sh` refuses to
run, `scripts/release-build.sh` refuses to build and the publication gate refuses everything. A
fork that publishes releases makes its own key with the steps below.

Tests never use `K`: the release and bundle tests replace it with a throwaway key generated in
their container (`scripts/release/pin-key.sh tree`), and test releases are `lem_testkeys` builds
pinning test key A (`pin-key.sh install-sh`, honoured by `package.sh` only for such a build).

**Rotation.** A rotation repeats the steps below for a new key `K'`, with one change in step 3: the
last release signed by `K` ships a binary pinning `{K'}`, so engines that update to it accept `K'`
from then on, and engines that have not updated still accept `K`. If `K` is lost, restore the
backup and rotate; if the backup is lost too, users reinstall with a new `install.sh` verified out
of band.

**The release scripts cannot publish a rotation yet.** They assume one key throughout:
`scripts/release/package.sh` refuses unless `install.sh` and the binary pin the same single key,
and the publication gate (`lem-release verify -pinned`) checks the manifest only against the keys
the tagged tree pins. A release signed by `K` whose binary pins `{K'}` is refused, and so is a tree
pinning both keys. A rotation needs those scripts changed first.

**The key ceremony**, which makes a key:

1. In a session with no other work open (no build, no browser), generate the key **with a
   password** (never `-W`):

   ```sh
   umask 077
   mkdir -p ~/.minisign
   minisign -G -p lem-release.pub -s ~/.minisign/lem-release.key
   ```

2. Copy `~/.minisign/lem-release.key` (it is encrypted with the password) to the offline backup,
   kept in a separate place from the machine. Keep the password apart from both.
3. In a branch, commit the public half, and only it, in four places in one change:
   - `lem-release.pub` at the repository root (the file `minisign -G` wrote);
   - `internal/release/keys_production.go`: the key's base64 line (line 2 of `lem-release.pub`) as
     the one entry of `pinnedKeys`, with its key ID in a comment;
   - `install.sh`: the same base64 between the quotes of the one `release_key='...'` line;
   - `README.md`: a "Release key" section with the key ID and the base64 line.

   `TestInstallScriptPinsTheProductionKey` fails unless `install.sh` and the binary pin the same
   single key; `scripts/release/package.sh` refuses to build if they differ.
4. In the homepage repository (lem.gg, [below](#4-lemgg)), commit the same `lem-release.pub` as a separate,
   separately reviewed change.
5. **Prove the pair before the first tag** signed by it. A `v*` tag can be neither moved
   nor deleted and a published release is immutable, so a committed public key that is not the half
   of the secret key would burn the version at step 4 of [A release](#2-a-release). In a signing session, from the
   checkout root:

   ```sh
   p="$(mktemp)" && echo probe >"$p"
   minisign -S -s ~/.minisign/lem-release.key -m "$p" -t probe
   minisign -Vm "$p" -p lem-release.pub
   rm -f "$p" "$p.minisig"
   ```

   `minisign -S` asks for the password. The verification must print `Signature and comment
   signature verified` and the trusted comment `probe`: the secret key then is the half of
   `lem-release.pub` (key ID `7203A5CFE7822481`, its first line), which the binary and `install.sh`
   pin. If it fails (minisign names a key ID mismatch or a bad signature), do not tag:
   find the right secret key, or make the key again.

The public key is now published in two places. Anyone can compare
`https://lem.gg/lem-release.pub` with `lem-release.pub` in this repository and the README.

## 2. A release

Assume version `X.Y.Z` at commit `SHA` (the full 40-hex ID, noted before tagging).

1. **Tag and let CI rebuild it.**

   ```sh
   git tag -a vX.Y.Z -m "Lem X.Y.Z" SHA
   git push origin vX.Y.Z
   ```

   The tag ruleset protects `v*` tags. The push runs `release-check.yml`. Its first job,
   `full-green`, refuses unless `SHA` is on main and CI's full tier is green on it. For each of
   main's workflows (runtime, e2e, Go, bundle, installer, both macOS ones, dashboard, CI), a run on
   `SHA` from a push, the schedule or a manual run must have succeeded, with every shard and job it
   must hold green (`scripts/ci-full-green.sh`). A suite main skipped because the merged pull
   request already passed it on the same tree (`reuse.yml`) counts only if the run's reuse job
   succeeded and `scripts/ci-reuse.sh` proves it again. A matrix skipped whole is one job under
   its unexpanded name (`runtime-e2e (${{ matrix.engine }} ${{ matrix.shard }}/2)`): only the
   workflow's own matrix job name stands for its listed jobs, and only as a skip; ended any
   other way, the run is not green. Its proof needs the pull request's gate run, which GitHub deletes after 90
   days: for an older commit, run each skipped workflow by hand (`gh workflow run <file> --ref
   vX.Y.Z`), which runs everything and counts. A merge pushed with `[skip ci]` has no main run at
   all, so a tag on it cannot be released. Only then does `build` run: it builds `SHA` in the same containers, read-only,
   and publishes only `SHA256SUMS` and the unsigned manifest as the artifact
   `release-hashes-vX.Y.Z`. No green, no artifact, so step 2 has nothing to compare with. If you
   tagged before main's runs finished, re-run the failed jobs once they are green (the tag cannot
   be moved). Wait for it to finish, then fetch its hashes:

   ```sh
   gh run download --repo lem-app/lem --name release-hashes-vX.Y.Z --dir /tmp/lem-ci-vX.Y.Z
   ```

2. **Build from your own checkout and compare:**

   ```sh
   git checkout SHA
   scripts/release-build.sh vX.Y.Z SHA --ci-hashes /tmp/lem-ci-vX.Y.Z
   ```

   It refuses unless the checkout is clean, `HEAD` is `SHA` and the tag on `origin` names `SHA`,
   and if any build tag is set; `--ci-hashes` is required. It writes `dist/vX.Y.Z/` (gitignored):
   both engine tarballs, the source tarball, the control-plane tarball, `install.sh`, the
   **unsigned** `lem-release.txt` and `SHA256SUMS`. The engine tarballs are Linux amd64, Linux
   arm64 and macOS arm64. Every engine asset must match CI's build. The
   control-plane tarball (it carries the dashboard, not yet proven reproducible) is
   only reported if it differs, and then the manifests are compared without their `lem-control`
   line. On a mismatch: stop, do not sign. The result is recorded in `dist/vX.Y.Z/CI-COMPARED`;
   `release-publish.sh` refuses without it.

   What the comparison proves: your machine and a fresh CI runner, from the same commit and the
   same pinned images, produced the same engine bytes, so a build input that differs between them
   (a tampered local cache, an unnoticed local file) shows. It does not prove the pinned images
   are honest, and says nothing about the dashboard. The in-container double build of the release
   tests (`scripts/release-test.sh`) proves less: determinism across directories in one container.
   The build needs about 10 GB of free disk; `scripts/e2e-clean.sh --mine` afterwards removes
   nothing it needs (it keeps no image).

3. **Sign, in a separate session** (a new terminal with nothing else running; the key is decrypted
   only here). These are the exact commands; the trusted comments are checked by the installer and
   the gate, so they must be exactly these strings (for a new key, step 5 of [The release key](#1-the-release-key) has proved the key
   pair before step 1):

   ```sh
   minisign -S -s ~/.minisign/lem-release.key -m dist/vX.Y.Z/lem-release.txt -t 'lem-release v2 X.Y.Z'
   minisign -S -s ~/.minisign/lem-release.key -m dist/vX.Y.Z/install.sh      -t 'lem install.sh v1 X.Y.Z'
   minisign -Vm dist/vX.Y.Z/lem-release.txt -p lem-release.pub
   minisign -Vm dist/vX.Y.Z/install.sh -p lem-release.pub
   ```

   minisign writes `lem-release.txt.minisig` and `install.sh.minisig` next to the files. (The
   default `minisign -S` is the prehashed `ED` algorithm; never pass `-l`.)

4. **Publish:**

   ```sh
   scripts/release-publish.sh vX.Y.Z SHA            # --not-latest for a patch of an older line
   ```

   Before uploading anything it checks the tag on `origin` again, the `CI-COMPARED` record, and that
   no release of the tag exists (an earlier run's draft is named, with `gh release delete vX.Y.Z
   --yes` to remove it). It copies the files once into a private directory, each with the hash
   `SHA256SUMS` lists, and runs the publication gate on that copy: `lem-release verify -pinned` in
   `docker/release-verify.Dockerfile`, built from `SHA`, which refuses unless the manifest and
   `install.sh` are signed by the production key `SHA` pins, with the right trusted comments,
   every listed file has its signed size and hash, `install.sh` pins that same key, and every
   engine tarball's `lem` pins it and not the test key. An unsigned or wrongly signed release, or one
   signed by any other key, is refused and nothing is uploaded. Then `gh release create --draft`,
   the upload of exactly the verified copy, the tag checked once more, and the publish, which makes
   the release immutable and attested. If anything fails after the draft exists, the draft is
   removed again.

5. **After publication**, `release-verify.yml` checks the release as shipped on a fresh
   runner: `minisign -V` with the committed `lem-release.pub`, the gate with the pinned key,
   `gh release verify-asset` on every asset, that the shipped binary's `lem version --keys` is
   exactly the key's ID, and the shipped `install.sh` over the downloaded assets in the installer
   image (`scripts/installer-test.sh --shipped`). Its `macos` job installs the macOS tarball on a
   fresh macOS 15 runner with `curl -fsSL …/install.sh | sh`, checks the
   installed binary (key, no quarantine, ad-hoc signature), `lem status`, `lem update` against
   GitHub and `lem uninstall` (`e2e/macos/shipped-test.sh`). Then update [lem.gg](#4-lemgg).

Installed machines update with `lem update`, which fetches the latest release (or `--version
vX.Y.Z`) from GitHub, or from the `https://` mirror in `LEM_DOWNLOAD_URL`, and verifies it with the
keys the installed binary pins before it fetches the tarball; running `install.sh` again does the
same.

Advisories: GitHub Security Advisories on `lem-app/lem` and the release notes; a
fix release names the advisory.

## 3. What users run

```sh
curl -fsSL https://lem.gg/install.sh | sh                                         # lem.gg
curl -fsSL https://github.com/lem-app/lem/releases/latest/download/install.sh | sh  # GitHub
curl -fsSL https://lem.gg/install.sh | sh -s -- --cp https://lem.example.org        # self-hosted
```

Without `--cp` the machine is enrolled to the hosted service, `https://app.lem.gg`; `lem install`
names the control plane on one line before it enrols, and a machine already enrolled stays where
it is. A self-hosted control plane needs `--cp` (and `--ca-file`, which needs `--cp`, for a
private CA; `docs/operations/self-host.md`). Run by a person at a terminal, `curl … | sh` does it
all in one run: install, the enrollment code, the wait for approval, the `yes` (asked on the
terminal, `/dev/tty`, since stdin is the script; the question names the control plane), the engine
started, and then, unless linger is already on or `--enable-linger` was passed, one more question:
"Keep Lem running when you're not logged in? Recommended for servers (runs loginctl
enable-linger) [Y/n]". Enter means yes, `n` or `no` means no (Lem then stops at logout; enable it
later with `loginctl enable-linger`), anything else asks once more and is then no. Every question
discards what was typed before it. Without a terminal
(CI, `ssh host cmd` without `-t`) the enrollment needs `--expect-issuer` and `--expect-account`;
without them Lem is installed, the run says one step is left and prints the one command that
finishes it, verbatim (`…/current/lem install --from …/.staging-…`), and exits with status 3. A declined approver ("nothing was enrolled … if you did not approve the code
yourself, someone else saw it") and any other enrollment error exit 1 with the reason. `--no-enroll` installs without enrolling. If `~/.local/bin` is not on the shell's
`PATH` yet, the last line says so and gives the `export PATH=…` line.

On a Mac (Apple silicon, macOS 15 or later) the same command installs Lem after
`brew install tmux minisign`; it runs as two LaunchAgents while the user is logged in (the README's "macOS"
section). Every release carries `lem_X.Y.Z_darwin_arm64.tar.gz`, and the
publication gate refuses a release without it.

The cautious path, which is what actually protects a first install: fetch
`install.sh` and `install.sh.minisig` (from either place), compare the key published at
`https://lem.gg/lem-release.pub` with the one in the GitHub README, check
`minisign -Vm install.sh -P <that key>`, read the script, then run `sh install.sh`.

Without OpenSSL 3, `install.sh` verifies with `minisign` when it is installed
(`LEM_VERIFIER=minisign`). By hand, with no script at all: download `lem-release.txt`, its
`.minisig` and `lem_X.Y.Z_linux_<arch>.tar.gz` into one directory,
`minisign -Vm lem-release.txt -P <key>`, compare the tarball's `sha256sum` with its `file` line,
`tar -xzf lem_X.Y.Z_linux_<arch>.tar.gz lem`, and run `./lem install --from .`. On a Mac, a
tarball downloaded in a browser is quarantined and its `lem` is blocked: after the checks above,
`xattr -d com.apple.quarantine lem`.

## 4. lem.gg

`https://lem.gg` is the homepage: an S3 bucket behind CloudFront, deployed from its own repository.
The release adds three files to it, and the homepage repository owns how they get there. Nothing in
this repository holds AWS credentials or touches AWS.

lem.gg is not presented as a second, independent channel for the key: that would need the
homepage's deploy (its AWS credentials) and its copy of the key to be out of reach of the GitHub
account that publishes releases (below).

| URL | What | Comes from |
|---|---|---|
| `https://lem.gg/install.sh` | the latest release's `install.sh`, byte for byte | the GitHub release asset, verified |
| `https://lem.gg/install.sh.minisig` | its signature | the GitHub release asset |
| `https://lem.gg/lem-release.pub` | the release public key | **the homepage repository's own committed copy** ([The release key](#1-the-release-key), step 4), never the release |

The homepage deploy, for a release `vX.Y.Z` named in a reviewed commit of the homepage repository
(a one-line file such as `lem-release-version`), does exactly this and fails closed:

```sh
gh release download vX.Y.Z --repo lem-app/lem --pattern install.sh --pattern install.sh.minisig --dir site-in
minisign -Vm site-in/install.sh -p lem-release.pub                   # the homepage's own key copy
grep -qx "trusted comment: lem install.sh v1 X.Y.Z" site-in/install.sh.minisig
grep -qxF "$(printf '\trelease_key=%s' "'$(sed -n 2p lem-release.pub)'")" site-in/install.sh
aws s3 cp site-in/install.sh        s3://<bucket>/install.sh        --content-type 'text/plain; charset=utf-8' --cache-control 'max-age=300'
aws s3 cp site-in/install.sh.minisig s3://<bucket>/install.sh.minisig --content-type 'text/plain; charset=utf-8' --cache-control 'max-age=300'
aws s3 cp lem-release.pub           s3://<bucket>/lem-release.pub   --content-type 'text/plain; charset=utf-8' --cache-control 'max-age=3600'
aws cloudfront create-invalidation --distribution-id <id> --paths /install.sh /install.sh.minisig /lem-release.pub
```

Rules for that deploy:

- **Content, never a redirect.** lem.gg serves the bytes itself. A redirect to GitHub adds a party
  that can substitute the script and checks nothing.
- **Verify with the homepage's own key copy**, and refuse an `install.sh` that pins another key.
  A compromised GitHub account cannot then get a new `install.sh` onto lem.gg without `K`: lem.gg
  keeps serving the last good one.
- **The deploy's AWS credentials, and the right to change the homepage's `lem-release.pub`, must
  not be reachable from the GitHub account** that publishes releases, for lem.gg to be a second
  channel at all: deploy from the maintainer's machine with AWS credentials kept outside GitHub,
  or from a CI in a separately controlled account. If the homepage is deployed by GitHub Actions
  of the same account (an OIDC role, say), lem.gg is not independent: say so in the README and
  do not call it a second channel.
- **Keep GitHub as the other channel**: `install.sh` and its `.minisig` stay release assets, the
  key stays in this repository and its README, so the two can be compared.

Serving from lem.gg does not make a first `curl … | sh` safer: that fetch is protected only by TLS,
and it adds parties that could substitute the script (the AWS account, lem.gg's DNS and registrar,
the homepage's deploy). What it adds is a second place to read the key.
