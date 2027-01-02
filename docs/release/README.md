# Releasing Lem

The maintainer's runbook. Nothing here runs in CI with a write token: CI rebuilds and compares
(`release-check.yml`) and checks what was published (`release-verify.yml`); signing and publishing
happen on the maintainer's machine.

**Build once, promote.** A release candidate `vX.Y.Z-rc.N` is built; the stable release `vX.Y.Z`
is not. It is the candidate's files, byte for byte, under the stable version's names, with a new
manifest that differs from the candidate's in its version alone, signed by the maintainer. The
binaries carry their commit and no version: `lem` and `lem-control` read their version from the
signed manifest kept beside them (the installer keeps it in the version's directory, the
control plane's release image beside `lem-control`). A binary with no manifest of its own beside
it, or one that does not verify with its pinned key or names another commit, says `unknown`.

Everything that builds runs in the pinned containers (`docker/release.Dockerfile`); the host needs
Docker, `git`, `gh` and `minisign`, and runs no code of the repository.

## 1. The release key

The release key `K` has the key ID **`7203A5CFE7822481`**. Its public half is `lem-release.pub` at
the repository root, the one entry of `pinnedKeys` in `internal/release/keys_production.go`, the
`release_key` line of `install.sh`, and the "Release key" section of `README.md`;
`lem version --keys` of a production build prints `7203A5CFE7822481`. The secret half is a
password-encrypted file on the maintainer's machine and an offline backup; it is in no repository
and no container.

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

## 2. A release

Assume version `X.Y.Z` at commit `SHA` (the full 40-hex ID, noted before tagging).

**A stable release is its candidate, promoted.** Tag `vX.Y.Z` on the commit of its latest
published candidate `vX.Y.Z-rc.N` (the highest `N` that is not a draft): `SHA` is that
candidate's commit. `release-check.yml` refuses a stable tag on any other commit, and
`scripts/release-promote.sh` takes that candidate's published files; both run
`scripts/release/candidate.sh`. A stable release with no published candidate at all is built like
a candidate, and needs its reason in the annotated tag's message, on a line of its own:

```sh
git tag -a vX.Y.Z -m "Lem X.Y.Z" -m "No-candidate: <why>" SHA
```

Both log that reason (the check as a warning on its run); `release-build.sh` records it in
`dist/vX.Y.Z/CANDIDATE`. The line counts only when no candidate of `X.Y.Z` is published: with
one, `release-build.sh` refuses the stable tag and names the promotion instead.

1. **Tag and let CI rebuild it.** For a stable release, first see that no quarantined test holds
   it back, as a pushed tag cannot be moved. Run it from a checkout of main, whatever `SHA` is: a
   tag runs its own commit's scripts, and a commit from before this check has none:

   ```sh
   scripts/release/quarantine.sh vX.Y.Z SHA
   ```

   It refuses while main's `quarantine.json` has a test whose cause is `product` or `unknown`, or
   one past its date, and where a test has left that list after `SHA` with either cause: `SHA` lacks
   the mend, and the release needs a new candidate. It names each and says
   what to do. `release-check.yml` runs it on the tag, and `release-promote.sh` and
   `release-publish.sh` again; a candidate passes. A tag refused for a cause that main then shows
   to be the test passes when the failed job is run again.

   ```sh
   git tag -a vX.Y.Z -m "Lem X.Y.Z" SHA
   git push origin vX.Y.Z
   ```

   The push runs `release-check.yml`, which refuses unless `SHA` is on main and `full.yml`, main's
   one run of every suite, is green on that very commit (`scripts/ci-full-green.sh`), a candidate's
   too: its newest run there, on its first attempt, with every job of
   `scripts/ci-full-green.sh --full-want` there and green. That run covers all that merged since the
   one before it, so not every commit has one: tag the newest that does,

   ```sh
   gh run list --workflow full.yml --branch main --status success --limit 5
   ```

   or start one for main as it is (`gh workflow run full.yml`). If you tagged before it finished,
   re-run the failed jobs once it is green (the tag cannot be moved). A run that passed only on a
   re-run does not count: start a new one. A commit from before `full.yml` is judged by each suite's
   own run on main, or the merge queue's. A stable tag is also refused unless it is on its latest
   published candidate's commit, or says why there is none (above).

   For a candidate (and a stable release without one) the check rebuilds the commit: wait for it
   to finish, then fetch its hashes:

   ```sh
   gh run download --repo lem-app/lem --name release-hashes-vX.Y.Z --dir /tmp/lem-ci-vX.Y.Z
   ```

   For a stable release with a candidate nothing is rebuilt: the check records what passed (the
   tag, its commit and its candidate) as the artifact `release-promotable-vX.Y.Z`, which step 2
   reads itself.

2. **A candidate: build from your own checkout and compare:**

   ```sh
   git checkout SHA
   scripts/release-build.sh vX.Y.Z-rc.N SHA --ci-hashes /tmp/lem-ci-vX.Y.Z-rc.N
   ```

   On a mismatch: stop, do not sign. The build needs about 10 GB of free disk; `scripts/e2e-clean.sh --mine` afterwards removes
   nothing it needs (it keeps no image). A stable release without a candidate is built the same
   way, with its own tag.

   **A stable release: promote its candidate.** Nothing is built; it takes a minute:

   ```sh
   git checkout SHA
   scripts/release-promote.sh vX.Y.Z SHA
   ```

   It refuses unless the checkout is clean at `SHA`, the tag names `SHA` on origin,
   `release-check.yml` passed on the tag (`release-promotable-vX.Y.Z`), the latest published
   candidate is on `SHA`, and no quarantined test holds the release back. It downloads every file that candidate published, checks its
   `lem-release.txt` against `lem-release.pub` and its trusted comment, and every file against
   that manifest's hash and size, with no exception. It writes `dist/vX.Y.Z/`: the same files under
   `X.Y.Z`'s names, the unsigned `lem-release.txt` that is the candidate's with the version changed
   and nothing else, the candidate's own signed manifest under `candidate/`, and the record
   `PROMOTED`. It needs `gh` and `minisign`.

3. **Before signing, look at main's runs of `SHA`** (`gh run list --repo lem-app/lem --commit SHA`):
   the check read `full.yml` alone, and a failure in any other stops the release here.

   **Sign, in a separate session** (a new terminal with nothing else running; the key is decrypted
   only here). These are the exact commands; the trusted comments are checked by the installer and
   the gate, so they must be exactly these strings (for a new key, step 5 of [The release key](#1-the-release-key) has proved the key
   pair before step 1):

   ```sh
   minisign -S -s ~/.minisign/lem-release.key -m dist/vX.Y.Z/lem-release.txt -t 'lem-release v3 X.Y.Z'
   minisign -S -s ~/.minisign/lem-release.key -m dist/vX.Y.Z/install.sh      -t 'lem install.sh v1 X.Y.Z'
   minisign -Vm dist/vX.Y.Z/lem-release.txt -p lem-release.pub
   minisign -Vm dist/vX.Y.Z/install.sh -p lem-release.pub
   ```

   The manifest's comment is its first line (`lem-release v3`) and the version; `release-build.sh`
   and `release-promote.sh` print both commands with the right strings. A promotion signs the
   candidate's `install.sh` again: the bytes are the same, the trusted comment names the stable
   version.

   minisign writes `lem-release.txt.minisig` and `install.sh.minisig` next to the files. (The
   default `minisign -S` is the prehashed `ED` algorithm; never pass `-l`.)

4. **The control plane first, then publish.** The terminal page and the dashboard come from the
   control plane, and a page older than the engine may not read what the engine sends: a machine
   updated before its control plane can show blank terminals. So before publishing, the hosted
   control plane runs `SHA` or a later commit of main. On the production CP instance, the commit
   it runs:

   ```sh
   sudo docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' \
     "$(sudo sed -n 's/^LEM_CONTROL_IMAGE=//p' /etc/lem/lem.env)"
   ```

   and in your checkout, with that commit as `PROD`:

   ```sh
   git fetch origin main && git merge-base --is-ancestor SHA PROD && echo "production has SHA"
   ```

   If it does not print `production has SHA`, promote `SHA` or a later commit first
   (`lem-promote`, [`staging.md`](../operations/staging.md)), then check again. For a candidate,
   the same holds for the control plane its machines use.

   The release notes say how to upgrade, and the first thing they say is the order: **the control
   plane first, then the machines** ([`upgrade.md`](../operations/upgrade.md)). The default notes
   say so; notes of your own (`--notes FILE`) start their "Upgrading" section with it.

   ```sh
   scripts/release-publish.sh vX.Y.Z SHA            # --not-latest for a patch of an older line
   ```

   For a promotion it first checks the directory against the candidate again, as GitHub serves it
   now: the candidate's signed manifest, with the version changed and nothing else, is the one in
   the directory, and the files are the ones `PROMOTED` records. The default notes say which
   candidate's files the release is.

   **A release candidate** is published the same way, from its own directory
   (`scripts/release-publish.sh vX.Y.Z-rc.N SHA`). The script always publishes it as a GitHub
   pre-release that is not the latest release, and refuses `--latest`: the installer and
   `lem update` keep taking the stable release. lem.gg stays on the stable release too.

5. **After publication**, `release-verify.yml` checks the release as shipped on a fresh
   runner: for a stable release with a candidate, that every file is the candidate's
   (`scripts/release/promoted.sh`), and that the shipped `lem`, beside the release's signed
   manifest, names the release's version and commit.

6. **lem.gg**, for a stable release (never a candidate): until this step, `https://lem.gg/install.sh`
   still installs the previous release. In a checkout of the homepage repository
   ([`lem-app/web`](https://github.com/lem-app/web)), on a new branch from its `main`, take the
   release's `install.sh` and signature, verified with the homepage's own key copy:

   ```sh
   gh release download vX.Y.Z --repo lem-app/lem --pattern install.sh --pattern install.sh.minisig --dir site-in
   minisign -Vm site-in/install.sh -p public/lem-release.pub
   grep -qx "trusted comment: lem install.sh v1 X.Y.Z" site-in/install.sh.minisig
   grep -qxF "$(printf '\trelease_key=%s' "'$(sed -n 2p public/lem-release.pub)'")" site-in/install.sh
   cp site-in/install.sh site-in/install.sh.minisig public/ && rm -rf site-in
   ```

   Any of the checks failing: stop, change nothing. Otherwise commit the two files alone
   ("Installer for Lem X.Y.Z"), open a pull request and merge it; the homepage deploys from its
   `main`. Then check what lem.gg serves is the release's:

   ```sh
   gh release download vX.Y.Z --repo lem-app/lem --pattern install.sh --pattern install.sh.minisig --dir rel
   curl -fsSL https://lem.gg/install.sh | cmp - rel/install.sh
   curl -fsSL https://lem.gg/install.sh.minisig | cmp - rel/install.sh.minisig
   rm -rf rel
   ```

   Both `cmp` print nothing. Until they do, the release is not finished.

7. **The dashboard's Update** follows by itself: there is nothing to do. Every 15 minutes production
   (`deploy/bin/lem-offer-release`) reads the latest stable release's signed manifest from GitHub and
   offers that release to machines whose engine is older and can update itself. It writes it to
   `/etc/lem/control/engine-release`, which `lem-control` reads at each request: nothing restarts,
   and a page shows it when it is next loaded. A release is offered only when:

   - the running `lem-control` verifies its signature, and it is newer than the one offered and no
     older than any offered before;
   - production's commit has the release's commit in its history: published before its commit is
     promoted, it is offered after the promotion;
   - `release-verify.yml` (step 5) passed on it. If that failed for a cause outside the release, run
     its failed jobs again.

   A candidate, or a release published with `--not-latest`, is never offered. The engine still
   installs only a signed release newer than its own. After a rollback of production to a commit
   without the offered release's, the next run withdraws the offer.

   ```sh
   journalctl -t lem | grep offer-release                 # what it did, and what it waits for
   sudo /opt/lem/deploy/bin/lem-selfcheck status          # a notice while it fails or is paused
   ```

   To withdraw a release, or to offer another, pause it first: without the pause, the next run puts
   the latest release back.

   ```sh
   sudo touch /var/lib/lem/offer/paused                   # removed, it goes back to the latest release
   echo vX.Y.Z | sudo tee /etc/lem/control/engine-release # or, for none: sudo truncate -s 0 on it
   ```

   The highest release ever offered is kept in `/var/lib/lem/offer/highest`, at first what
   `LEM_ENGINE_RELEASE` named when `provision.sh` ran. While the latest release is older than it, the
   run fails with a notice: expected after a bad release is deleted, until the next one. If the file is
   wrong, remove it.

   `LEM_ENGINE_RELEASE` in `/etc/lem/lem.env` wins over all of this, and needs `lem-up`, which
   reconnects every open tab: production leaves it empty.

8. **The changelog**, for a stable release: after the tag, on a new branch from main as it is now,
   put `## [X.Y.Z] - YYYY-MM-DD` above what the release holds, and leave under `## [Unreleased]` what
   merged after `SHA`. Before the pull request is queued, merge main into it and compare the section
   with what the tag has under Unreleased:

   ```sh
   git fetch origin main && git merge origin/main
   diff <(git show vX.Y.Z:CHANGELOG.md | sed -n '/^## \[Unreleased\]/,/^## \[[0-9]/p') \
     <(sed -n '/^## \[X.Y.Z\]/,/^## \[/p' CHANGELOG.md)
   ```

   Only the heading differs. Any other line came from a change merged after the tag: move it back
   under `## [Unreleased]`. No check sees it there, and once this is merged
   `scripts/check-released-notes.sh` refuses to have the section changed.

Advisories: GitHub Security Advisories on `lem-app/lem` and the release notes; a
fix release names the advisory.

## 3. What users run

```sh
curl -fsSL https://lem.gg/install.sh | sh                                         # lem.gg
curl -fsSL https://github.com/lem-app/lem/releases/latest/download/install.sh | sh  # GitHub
curl -fsSL https://lem.gg/install.sh | sh -s -- --cp https://lem.example.org        # self-hosted
```

A release candidate is installed only by name: `sh -s -- --version vX.Y.Z-rc.N` on a new machine,
`lem update --version vX.Y.Z-rc.N` on an installed one. Without `--version` both fetch the latest
stable release, and refuse a fetched release that is a candidate; a release in a local directory
given by flag (`lem update --from DIR`) is taken as asked. On a machine running a candidate:

- a plain `lem update` before `X.Y.Z` is published is refused, because the latest stable release
  is older than the candidate, and nothing changes;
- a plain `lem update` once `X.Y.Z` is published moves it to `X.Y.Z`;
- going from one candidate to the next (`rc.1` to `rc.2`) needs `--version` again.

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

The code a control plane sends to browsers is checked against a release from outside: the
control-plane tarball carries `share/served-manifest.txt`, the hash of every file served to
browsers and its pinned response headers, and a control plane publishes the same list with the
values it splices in at `/.well-known/lem-served-manifest`.
`scripts/verify-served.sh https://app.lem.gg --release vX.Y.Z` checks the release's signature,
fetches every listed file as a browser does, and prints each difference; its `uncovered` lines
say what it does not check. It runs bash, curl, OpenSSL 3, sha256sum, tar, gzip, awk,
grep, sed, diffutils and coreutils, nothing else of the repository. A check sees only what this client was sent, when it
asked: a server can send another browser something else. Staging runs builds of main, which no
release signs: there is no list to compare it with.

## 4. lem.gg

`https://lem.gg` is the homepage: an S3 bucket behind CloudFront, deployed from its own repository.
A pull request there copies the release files into its `public/` ([A release](#2-a-release), step 6).
Nothing in this repository holds AWS credentials or touches AWS.

lem.gg is not presented as a second, independent channel for the key: that would need the
homepage's deploy (its AWS credentials) and its copy of the key to be out of reach of the GitHub
account that publishes releases (below).

| URL | What | Comes from |
|---|---|---|
| `https://lem.gg/install.sh` | the latest release's `install.sh`, byte for byte | the GitHub release asset, verified |
| `https://lem.gg/install.sh.minisig` | its signature | the GitHub release asset |
| `https://lem.gg/lem-release.pub` | the release public key | **the homepage repository's own committed copy** ([The release key](#1-the-release-key), step 4), never the release |

Once the pull request is merged, the homepage repository's deploy workflow builds the site, copies
the three files from `public/` to the bucket, uncached (`no-cache`), and invalidates CloudFront.

Rules for the homepage's release files:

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
